// Sequential form engine, modeled on OpenCode's TUI form machine
// (`packages/tui/src/component/dialog-integration.tsx` formAnswer +
// `packages/tui/src/util/form.ts`): fields are asked one at a time in
// declaration order, each answer is validated before moving on, and a
// cancel at any field discards the whole run (Promise resolves null).
//
// Unlike OpenCode, this runs on Ink primitives: TextInput for text-like
// fields (with `mask` for secrets, which OpenCode does not mask), Select
// for boolean/single-choice, SelectMulti for multi-select. Keyboard
// arbitration follows the repo's proven recipe (AskUserQuestion /
// ApiKeyStep): navigation bindings are deactivated while a text field is
// focused, and Dialog receives isCancelActive={false} in that state, so
// Esc/Ctrl-C reach the field instead of being consumed by the dialog.
//
// This component is intentionally small and self-contained: no wizard
// context, no store. Callers drive it with askForm() from an async flow,
// exactly like the reference's formAnswer.

import React, { useCallback, useState } from 'react'
import { Box, Text } from '../../ink.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import TextInput from '../TextInput.js'
import { Select } from '../CustomSelect/select.js'
import { SelectMulti } from '../CustomSelect/SelectMulti.js'
import { Dialog } from './Dialog.js'

export type FormFieldType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'select'
  | 'multiselect'

export type FormFieldOption = {
  label: string
  value: string | number | boolean
  description?: string
}

export type FormField = {
  key: string
  label: string
  help?: string
  type: FormFieldType
  required?: boolean
  /** Options for select/multiselect/boolean fields. */
  options?: FormFieldOption[]
  /** Initial value, also used when the field is skipped or hidden. */
  default?: string | number | boolean | Array<string | number | boolean>
  placeholder?: string
  /** Render-only masking for secrets (see TextInput mask). */
  mask?: string
  /** Hidden fields never render; they take `default` (or undefined). */
  hidden?: boolean
  /** Dynamic visibility: false means the field is skipped entirely. */
  when?: (answers: FormAnswers) => boolean
  /** Custom validation. Return an error message, or undefined when valid. */
  validate?: (value: FormValue) => string | undefined
  /** Bounds for number/integer fields. */
  minimum?: number
  maximum?: number
}

export type FormValue = string | number | boolean | Array<string | number | boolean> | undefined
export type FormAnswers = Record<string, FormValue>

/**
 * Validate one collected value against its field, mirroring OpenCode's
 * formValidateValue: required, numeric bounds, integer-ness. Custom
 * `validate` runs last and its message wins. Empty optional values are
 * valid and skip the remaining checks.
 */
export function validateFormField(field: FormField, value: FormValue): string | undefined {
  const empty =
    value === undefined ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  if (empty) {
    return field.required ? `${field.label} is required.` : undefined
  }
  if (field.type === 'number' || field.type === 'integer') {
    const num = typeof value === 'number' ? value : Number(value)
    if (Number.isNaN(num)) return `${field.label} must be a number.`
    if (field.type === 'integer' && !Number.isInteger(num)) {
      return `${field.label} must be a whole number.`
    }
    if (field.minimum !== undefined && num < field.minimum) {
      return `${field.label} must be at least ${field.minimum}.`
    }
    if (field.maximum !== undefined && num > field.maximum) {
      return `${field.label} must be at most ${field.maximum}.`
    }
  }
  if (field.validate) return field.validate(value)
  return undefined
}

/** Coerce a raw text answer into the field's typed value. */
export function coerceFormValue(field: FormField, raw: string): FormValue {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (field.type === 'number') {
    const num = Number(trimmed)
    return Number.isNaN(num) ? trimmed : num
  }
  if (field.type === 'integer') {
    const num = Number.parseInt(trimmed, 10)
    return Number.isNaN(num) ? trimmed : num
  }
  return trimmed
}

type AskFormOptions = {
  /** Dialog title shown above the current field. */
  title?: string
  /** Render without the Dialog border (embedded in another Pane). */
  hideBorder?: boolean
  /** Called when the whole form is cancelled (Esc at any field). */
  onCancel?: () => void
}

/**
 * Ask a sequence of fields one at a time and resolve with the collected
 * answers, or null when the user cancels any field. This is the Vapecode
 * counterpart of OpenCode's formAnswer(): answers accumulate in order,
 * `when`-gated fields are skipped, hidden fields take their default, and
 * there is no revisiting of earlier answers.
 *
 * Rendered through FormRunner; callers normally use askForm() inside an
 * async flow and render <FormRunner/> in their tree while awaiting.
 */
export function askForm(
  fields: FormField[],
  initialAnswers: FormAnswers = {},
): Promise<FormAnswers | null> {
  return new Promise<FormAnswers | null>(resolve => {
    // A replaced request must never hang its awaiter: settle it as a
    // cancel (null) before the new request takes the slot.
    activeFormRequest?.resolve(null)
    activeFormRequest = { fields, initialAnswers, resolve }
    notifyFormChange()
  })
}

type FormRequest = {
  fields: FormField[]
  initialAnswers: FormAnswers
  resolve: (answers: FormAnswers | null) => void
}

// Module-level slot for the in-flight request. The form UI is a singleton
// (one dialog at a time in a TUI), so a single slot matches the reference
// design; askForm replaces any previous request by resolving it with null.
// Subscribers (FormRunner) are notified synchronously on every change so
// an externally initiated askForm mounts its first field immediately.
let activeFormRequest: FormRequest | undefined
let formVersion = 0
const formListeners = new Set<() => void>()

function notifyFormChange(): void {
  formVersion++
  for (const listener of formListeners) listener()
}

function subscribeForm(listener: () => void): () => void {
  formListeners.add(listener)
  return () => {
    formListeners.delete(listener)
  }
}

function getFormVersion(): number {
  return formVersion
}

function nextActiveIndex(
  fields: FormField[],
  answers: FormAnswers,
  from: number,
): number {
  for (let i = from; i < fields.length; i++) {
    const field = fields[i]!
    if (field.when && !field.when(answers)) {
      // A skipped field still contributes its default so later `when`
      // gates reading it see a value instead of undefined.
      if (!(field.key in answers) && field.default !== undefined) {
        answers[field.key] = field.default
      }
      continue
    }
    return i
  }
  return -1
}

function seedHiddenAnswers(fields: FormField[], answers: FormAnswers): void {
  for (const field of fields) {
    if (!field.hidden) continue
    if (!(field.key in answers)) answers[field.key] = field.default
  }
}

/**
 * Renders the currently active form request, one field at a time.
 * Mount exactly once near the app root of the hosting panel; drive it
 * with askForm(). When idle it renders nothing.
 */
export function FormRunner({ title, hideBorder }: AskFormOptions = {}): React.ReactNode {
  React.useSyncExternalStore(subscribeForm, getFormVersion)
  const request = activeFormRequest

  const finish = useCallback((answers: FormAnswers | null) => {
    const current = activeFormRequest
    activeFormRequest = undefined
    notifyFormChange()
    current?.resolve(answers)
  }, [])

  if (!request) return null

  return (
    <FormSession
      key={request.fields.map(f => f.key).join(',')}
      request={request}
      title={title}
      hideBorder={hideBorder}
      onFinish={finish}
    />
  )
}

type FormSessionProps = {
  request: FormRequest
  title?: string
  hideBorder?: boolean
  onFinish: (answers: FormAnswers | null) => void
}

function FormSession({ request, title, hideBorder, onFinish }: FormSessionProps): React.ReactNode {
  const [answers, setAnswers] = useState<FormAnswers>(() => {
    const seeded: FormAnswers = { ...request.initialAnswers }
    seedHiddenAnswers(request.fields, seeded)
    return seeded
  })
  // Start index is computed from the seeded answers (hidden defaults
  // included), not the raw initialAnswers: a `when` gate may read a
  // hidden field's default and must see it from the first field on.
  const [index, setIndex] = useState(() => nextActiveIndex(request.fields, answers, 0))
  const [error, setError] = useState<string | undefined>(undefined)

  const field = index >= 0 ? request.fields[index] : undefined

  const advance = useCallback(
    (value: FormValue) => {
      if (!field) return
      const next: FormAnswers = { ...answers, [field.key]: value }
      setAnswers(next)
      setError(undefined)
      const nextIndex = nextActiveIndex(request.fields, next, index + 1)
      if (nextIndex === -1) {
        onFinish(next)
      } else {
        setIndex(nextIndex)
      }
    },
    [answers, field, index, onFinish, request.fields],
  )

  const cancel = useCallback(() => {
    onFinish(null)
  }, [onFinish])

  if (!field) {
    // All fields skipped/hidden: resolve immediately with what we have.
    return (
      <FinishedForm answers={answers} onFinish={onFinish} />
    )
  }

  const isTextField = field.type === 'string' || field.type === 'number' || field.type === 'integer'

  return (
    <Dialog
      title={title ?? field.label}
      subtitle={field.help}
      onCancel={cancel}
      hideBorder={hideBorder}
      hideInputGuide
      isCancelActive={!isTextField}
    >
      <Box flexDirection="column">
        <FormFieldInput
          key={field.key}
          field={field}
          initialValue={answers[field.key] ?? field.default}
          onCommit={advance}
          onError={setError}
          onCancel={cancel}
        />
        {error ? (
          <Box marginTop={1}>
            <Text color="error">{error}</Text>
          </Box>
        ) : null}
      </Box>
    </Dialog>
  )
}

// Resolves the form on the next render when no field is active. Kept as a
// component so the resolution happens after mount, not during render of
// the parent.
function FinishedForm({
  answers,
  onFinish,
}: {
  answers: FormAnswers
  onFinish: (answers: FormAnswers | null) => void
}): React.ReactNode {
  React.useEffect(() => {
    onFinish(answers)
  }, [answers, onFinish])
  return null
}

type FormFieldInputProps = {
  field: FormField
  initialValue: FormValue
  onCommit: (value: FormValue) => void
  onError: (message: string | undefined) => void
  onCancel?: () => void
}

function FormFieldInput({ field, initialValue, onCommit, onError, onCancel }: FormFieldInputProps): React.ReactNode {
  if (field.type === 'boolean' || field.type === 'select') {
    return <SelectFieldInput field={field} initialValue={initialValue} onCommit={onCommit} onError={onError} onCancel={onCancel} />
  }
  if (field.type === 'multiselect') {
    return <MultiSelectFieldInput field={field} initialValue={initialValue} onCommit={onCommit} onError={onError} onCancel={onCancel} />
  }
  return <TextFieldInput field={field} initialValue={initialValue} onCommit={onCommit} onError={onError} />
}

function TextFieldInput({ field, initialValue, onCommit, onError }: FormFieldInputProps): React.ReactNode {
  const terminalSize = useTerminalSize()
  const initialText =
    typeof initialValue === 'string'
      ? initialValue
      : typeof initialValue === 'number' || typeof initialValue === 'boolean'
        ? String(initialValue)
        : ''
  const [value, setValue] = useState(initialText)
  const [cursorOffset, setCursorOffset] = useState(initialText.length)

  const submit = useCallback(
    (raw: string) => {
      const coerced = coerceFormValue(field, raw)
      const problem = validateFormField(field, coerced)
      if (problem) {
        onError(problem)
        return
      }
      onCommit(coerced)
    },
    [field, onCommit, onError],
  )

  // Secret fields take the whole paste as the value (ApiKeyStep pattern):
  // bracketed paste arrives chunked, and onPaste bypasses that entirely.
  const handlePaste = useCallback(
    (text: string) => {
      setValue(text)
      setCursorOffset(text.length)
      onError(undefined)
    },
    [onError],
  )

  return (
    <TextInput
      value={value}
      onChange={next => {
        setValue(next)
        onError(undefined)
      }}
      onSubmit={submit}
      onPaste={handlePaste}
      focus={true}
      multiline={false}
      mask={field.mask}
      placeholder={field.placeholder}
      columns={Math.max(20, terminalSize.columns - 12)}
      cursorOffset={cursorOffset}
      onChangeCursorOffset={setCursorOffset}
      showCursor={true}
    />
  )
}

function SelectFieldInput({ field, initialValue, onCommit, onError, onCancel }: FormFieldInputProps): React.ReactNode {
  const options = field.options ?? (field.type === 'boolean'
    ? [
        { label: 'Yes', value: true },
        { label: 'No', value: false },
      ]
    : [])
  const defaultValue =
    initialValue !== undefined
      ? initialValue
      : field.default !== undefined && !Array.isArray(field.default)
        ? field.default
        : options[0]?.value

  const handleChange = useCallback(
    (value: string | number | boolean) => {
      const problem = validateFormField(field, value)
      if (problem) {
        onError(problem)
        return
      }
      onCommit(value)
    },
    [field, onCommit, onError],
  )

  return (
    <Select
      options={options.map(option => ({
        label: option.label,
        value: option.value,
        description: option.description,
      }))}
      defaultValue={defaultValue as string | number | boolean}
      onChange={handleChange}
      onCancel={() => {
        // Esc at a select field cancels the whole form (the Dialog-level
        // handler never sees it: the child's select:cancel fires first
        // and stops propagation). Clearing an error is not a cancel.
        if (onCancel) onCancel()
        else onError(undefined)
      }}
    />
  )
}

function MultiSelectFieldInput({ field, initialValue, onCommit, onError, onCancel }: FormFieldInputProps): React.ReactNode {
  const options = field.options ?? []
  const initial = Array.isArray(initialValue)
    ? initialValue
    : Array.isArray(field.default)
      ? field.default
      : []

  const handleSubmit = useCallback(
    (values: Array<string | number | boolean>) => {
      const problem = validateFormField(field, values)
      if (problem) {
        onError(problem)
        return
      }
      onCommit(values)
    },
    [field, onCommit, onError],
  )

  return (
    <SelectMulti
      options={options.map(option => ({
        label: option.label,
        value: option.value,
        description: option.description,
      }))}
      defaultValue={initial as Array<string | number | boolean>}
      submitButtonText="Continue"
      onSubmit={handleSubmit}
      onCancel={() => {
        // Esc at a select field cancels the whole form (the Dialog-level
        // handler never sees it: the child's select:cancel fires first
        // and stops propagation). Clearing an error is not a cancel.
        if (onCancel) onCancel()
        else onError(undefined)
      }}
    />
  )
}
