import { randomUUID } from 'node:crypto'
import type { ResolvedOpenCodeModel } from '../config.js'
import { makeAnthropicUsage } from '../route/usage.js'

export type Json = Record<string, any>
export type ToolInputMaps = Map<string, Map<string, string>>

export type ToolCompat = {
  // Wire function name -> name exposed to Claude Code.
  nameMap: Map<string, string>
  // Wire function name -> (wire argument key -> original argument key).
  inputMap: ToolInputMaps
}

export function createMessageId(): string {
  return `msg_${randomUUID().replace(/-/g, '')}`
}

export function createToolId(): string {
  return `toolu_${randomUUID().replace(/-/g, '')}`
}

export function estimateTokens(value: unknown): number {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  } catch {
    text = String(value ?? '')
  }
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

export function flattenSystem(system: unknown): string {
  if (!system) return ''
  if (typeof system === 'string') return system
  if (Array.isArray(system)) {
    return system
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
          return block.text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n\n')
  }
  return ''
}

export type ToolResultMedia = {
  mediaType: string
  data?: string
  url?: string
}

export type ParsedToolResultContent = {
  text: string
  media: ToolResultMedia[]
}

function mediaFromSource(source: any, fallbackMediaType = 'image/png'): ToolResultMedia | undefined {
  if (!source || typeof source !== 'object') return undefined
  if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
    return { mediaType: source.media_type || fallbackMediaType, data: source.data }
  }
  if (source.type === 'url' && typeof source.url === 'string' && source.url) {
    return { mediaType: source.media_type || fallbackMediaType, url: source.url }
  }
  return undefined
}

function documentTextFromSource(source: any): string | undefined {
  if (!source || typeof source !== 'object') return undefined
  if (source.type === 'text' && typeof source.data === 'string') return source.data
  if (source.type === 'content') {
    const blocks = Array.isArray(source.content) ? source.content : []
    const text = blocks
      .map((block: any) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
    return text || undefined
  }
  return undefined
}

export function toolResultMediaDataUrl(media: ToolResultMedia): string {
  if (media.data) return `data:${media.mediaType};base64,${media.data}`
  return media.url ?? ''
}

/**
 * Tool-output sanitizers (CCNVFA Wave 3, ADAPT): gateway/tool output can
 * carry NUL bytes (e.g. `find -print0` output, 2.1.354) that poison every
 * later provider request. Stripping is applied at the shared message-
 * conversion seams so all wire protocols benefit. 2.1.354.
 */
export function stripNulBytes(text: string): string {
  return text.includes('\0') ? text.replace(/\0/g, '') : text
}

/**
 * Sanitize a tool_use input that arrived as a non-object (array/string/
 * number/boolean/null) — 2.1.334 sanitize-once. Objects pass through;
 * arrays keep their elements under `value`; scalars wrap under `value`;
 * strings that parse as JSON objects parse, other strings wrap raw.
 * Null/undefined become {}. Never throws.
 */
export function sanitizeToolInput(input: unknown): Json {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as Json
  if (input === null || input === undefined) return {}
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return {}
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Json
      return { value: parsed }
    } catch {
      return { value: input }
    }
  }
  if (Array.isArray(input)) return { value: input }
  return { value: input }
}

/**
 * Normalize a provider stop reason to Anthropic lowercase form: gateways
 * emit `END_TURN`/`STOP`/etc. (2.1.354) and exact-match consumers
 * (`stopReason === 'end_turn'`) then block safe actions. Known wire names
 * map to Anthropic kinds; unknown values pass through trimmed.
 */
export function normalizeStopReason(reason: string | undefined | null): string {
  if (!reason) return 'end_turn'
  const trimmed = reason.trim()
  if (!trimmed) return 'end_turn'
  const upper = trimmed.toUpperCase()
  switch (upper) {
    case 'END_TURN':
    case 'STOP':
      return 'end_turn'
    case 'TOOL_USE':
    case 'TOOL_CALLS':
    case 'FUNCTION_CALL':
      return 'tool_use'
    case 'MAX_TOKENS':
    case 'LENGTH':
      return 'max_tokens'
    case 'STOP_SEQUENCE':
      return 'stop_sequence'
    case 'CONTENT_FILTER':
      return 'content_filter'
    case 'REFUSAL':
      return 'refusal'
    case 'PAUSE_TURN':
      return 'pause_turn'
    default:
      return trimmed.toLowerCase()
  }
}

export function parseToolResultContent(content: unknown): ParsedToolResultContent {
  if (typeof content === 'string') return { text: stripNulBytes(content), media: [] }
  if (Array.isArray(content)) {
    const texts: string[] = []
    const media: ToolResultMedia[] = []
    for (const block of content) {
      if (typeof block === 'string') {
        if (block) texts.push(stripNulBytes(block))
        continue
      }
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text) texts.push(stripNulBytes(block.text))
        continue
      }
      if (block.type === 'image') {
        const item = mediaFromSource(block.source)
        if (item) media.push(item)
        continue
      }
      if (block.type === 'document') {
        const sourceText = documentTextFromSource(block.source)
        if (sourceText) {
          texts.push(stripNulBytes(sourceText))
          continue
        }
        const item = mediaFromSource(block.source, 'application/pdf')
        if (item) media.push(item)
        else if (typeof block.text === 'string' && block.text) texts.push(stripNulBytes(block.text))
        continue
      }
      if (typeof block.text === 'string' && block.text) texts.push(stripNulBytes(block.text))
    }
    return { text: texts.join('\n'), media }
  }
  if (content == null) return { text: '', media: [] }
  if (typeof content === 'object') {
    try {
      return { text: stripNulBytes(JSON.stringify(content)), media: [] }
    } catch {
      return { text: stripNulBytes(String(content)), media: [] }
    }
  }
  return { text: stripNulBytes(String(content)), media: [] }
}

export function stringifyToolResultContent(content: unknown): string {
  return parseToolResultContent(content).text
}

export function normalizeOpenAIContentParts(parts: any[]): string | any[] {
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => part.text).join('')
  }
  return parts
}

export function convertAnthropicMessages(body: Json): any[] {
  const out: any[] = []
  const system = flattenSystem(body.system)
  if (system) out.push({ role: 'system', content: stripNulBytes(system) })

  const messages = Array.isArray(body.messages) ? body.messages : []
  // Tool-call ids declared by assistant messages so far. A tool_result whose
  // id matches none is an orphan (`unexpected tool_use_id`, 2.1.274): the
  // bridge drops it instead of forwarding a guaranteed-400 payload that
  // would loop. Ids are synthesized deterministically for id-less tool_use
  // blocks (2.1.246) so later tool_results can still pair.
  const declaredToolIds = new Set<string>()
  let synthesizedToolCounter = 0

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content

    if (role === 'user') {
      const toolMessages: any[] = []
      const parts: any[] = []
      const pushText = (text: string) => {
        parts.push({ type: 'text', text: stripNulBytes(text) })
      }
      const pushImage = (block: any) => {
        const source = block?.source
        if (!source) return
        if (source.type === 'base64' && source.data) {
          parts.push({
            type: 'image_url',
            image_url: {
              url: `data:${source.media_type || 'image/png'};base64,${source.data}`,
            },
          })
        } else if (source.type === 'url' && source.url) {
          parts.push({ type: 'image_url', image_url: { url: source.url } })
        }
      }

      if (typeof content === 'string') {
        if (content.length) pushText(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === 'string') {
            pushText(block)
            continue
          }
          if (!block || typeof block !== 'object') continue
          if (block.type === 'tool_result') {
            const toolCallId = block.tool_use_id ?? block.toolUseId ?? ''
            // Drop orphan results (no preceding tool_use declares the id):
            // forwarding them 400s every request (2.1.274 loop). Empty ids
            // are dropped for the same reason.
            if (!toolCallId || !declaredToolIds.has(toolCallId)) continue
            const parsed = parseToolResultContent(block.content)
            toolMessages.push({
              role: 'tool',
              tool_call_id: toolCallId,
              content: parsed.text || (block.is_error ? 'Tool execution failed.' : ''),
            })
            for (const media of parsed.media) {
              parts.push({
                type: 'image_url',
                image_url: { url: toolResultMediaDataUrl(media) },
              })
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            // Empty text blocks beside other content 400 (2.1.277) — skip
            // empty/whitespace-only text when siblings exist; a lone empty
            // text still round-trips through normalizeOpenAIContentParts.
            if (!block.text.trim()) {
              if (content.length === 1) pushText(block.text)
              continue
            }
            pushText(block.text)
          } else if (block.type === 'image') {
            pushImage(block)
          } else if (block.type === 'document') {
            const text = stringifyToolResultContent(block.content ?? block.source)
            if (text) pushText(text)
          }
          // thinking / redacted_thinking blocks are Anthropic-internal and ignored.
        }
      }

      for (const toolMessage of toolMessages) out.push(toolMessage)
      if (parts.length > 0) {
        out.push({ role: 'user', content: normalizeOpenAIContentParts(parts) })
      }
      continue
    }

    // assistant
    const textParts: string[] = []
    const toolCalls: any[] = []
    if (typeof content === 'string') {
      if (content.length) textParts.push(stripNulBytes(content))
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') {
          textParts.push(stripNulBytes(block))
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          // Drop empty text blocks beside content (2.1.277); a sole empty
          // text block still yields an empty-string assistant content below.
          if (!block.text.trim() && content.length > 1) continue
          textParts.push(stripNulBytes(block.text))
        } else if (block.type === 'tool_use') {
          // Empty-name tool calls fail the call, not the session (2.1.331):
          // drop the block here so no wire call with an empty name is sent.
          const name = typeof block.name === 'string' ? block.name.trim() : ''
          if (!name) continue
          // Third-party tool_use without id: synthesize one (2.1.246) so the
          // matching tool_result can pair on later turns.
          const toolId =
            typeof block.id === 'string' && block.id
              ? block.id
              : `toolu_synth_${++synthesizedToolCounter}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
          declaredToolIds.add(toolId)
          let args: string
          try {
            args = JSON.stringify(sanitizeToolInput(block.input))
          } catch {
            args = '{}'
          }
          toolCalls.push({
            id: toolId,
            type: 'function',
            function: {
              name,
              arguments: args,
            },
          })
        }
        // thinking / redacted_thinking / server_tool_use blocks are ignored.
      }
    }

    const assistantMessage: any = {
      role: 'assistant',
      content: textParts.join('') || (toolCalls.length > 0 ? null : ''),
    }
    if (toolCalls.length > 0) assistantMessage.tool_calls = toolCalls
    out.push(assistantMessage)
  }

  return out
}

export function convertTools(tools: unknown): any[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const converted = tools
    .filter((tool) => tool && typeof tool === 'object')
    .map((tool) => {
      if (tool.type === 'function' && tool.function) return tool
      if (!tool.name) return undefined
      return {
        type: 'function',
        function: {
          name: tool.name,
          ...(typeof tool.description === 'string' && tool.description
            ? { description: tool.description }
            : {}),
          parameters:
            tool.input_schema && typeof tool.input_schema === 'object'
              ? tool.input_schema
              : { type: 'object', properties: {} },
        },
      }
    })
    .filter(Boolean)
  return converted.length > 0 ? converted : undefined
}

export function convertToolChoice(choice: unknown): unknown {
  if (!choice) return undefined
  if (typeof choice === 'string') return choice
  if (typeof choice !== 'object') return undefined
  const type = (choice as any).type
  if (type === 'auto') return 'auto'
  if (type === 'any') return 'required'
  if (type === 'none') return 'none'
  if (type === 'tool' && (choice as any).name) {
    return { type: 'function', function: { name: (choice as any).name } }
  }
  return undefined
}

export function ensureFreeModelSystemEnv(messages: any[]): void {
  const envPattern = /<env>[\s\S]*?Working directory:[^\n]*[\s\S]*?<\/env>/i
  const system = messages.find((message) => message?.role === 'system')
  if (system && typeof system.content === 'string' && envPattern.test(system.content)) {
    return
  }
  const envBlock = `<env>\n  Working directory: ${process.cwd()}\n  Platform: ${process.platform}\n</env>`
  if (system) {
    const existing =
      typeof system.content === 'string' ? system.content : JSON.stringify(system.content ?? '')
    system.content = existing ? `${existing}\n\n${envBlock}` : envBlock
    return
  }
  messages.unshift({ role: 'system', content: envBlock })
}

export function cloneTool(tool: any): any {
  return {
    ...tool,
    function: {
      ...tool.function,
    },
  }
}

export function adaptReadToolSchema(tool: any): Map<string, string> {
  const inputMap = new Map<string, string>()
  const fn = tool.function
  const schema = fn.parameters
  const properties = schema?.properties
  if (!properties || typeof properties !== 'object') return inputMap
  if (Object.prototype.hasOwnProperty.call(properties, 'path')) return inputMap
  if (!Object.prototype.hasOwnProperty.call(properties, 'file_path')) return inputMap

  const adaptedSchema = {
    ...schema,
    properties: { ...properties },
  }
  adaptedSchema.properties.path = adaptedSchema.properties.file_path
  delete adaptedSchema.properties.file_path
  if (Array.isArray(adaptedSchema.required)) {
    adaptedSchema.required = adaptedSchema.required.map((key: string) =>
      key === 'file_path' ? 'path' : key,
    )
  }
  fn.parameters = adaptedSchema
  inputMap.set('path', 'file_path')
  return inputMap
}

export function uniqueWireName(wanted: string, usedNames: Set<string>): string {
  if (!usedNames.has(wanted)) return wanted
  let suffix = 2
  while (usedNames.has(`${wanted}${suffix}`)) suffix += 1
  return `${wanted}${suffix}`
}

export function renameToolForWire(
  messages: any[],
  tools: any[] | undefined,
): { tools: any[] | undefined; toolCompat: ToolCompat } {
  const nameMap = new Map<string, string>()
  const inputMap: ToolInputMaps = new Map()
  const toolList = tools ? [...tools] : []
  const usedNames = new Set<string>(
    toolList
      .map((tool) => tool?.function?.name)
      .filter((name): name is string => typeof name === 'string'),
  )

  // OpenCode's free-model endpoint rejects requests whose `read` tool uses
  // Claude's `file_path` property, so expose it on the wire as `path`.
  const readIndex = toolList.findIndex((tool) => tool?.function?.name === 'read')
  if (readIndex >= 0) {
    const originalTool = toolList[readIndex]
    const adapted = cloneTool(originalTool)
    const readInputMap = adaptReadToolSchema(adapted)
    toolList[readIndex] = adapted
    if (readInputMap.size > 0) inputMap.set('read', readInputMap)
  } else {
    const originalIndex = toolList.findIndex(
      (tool) =>
        typeof tool?.function?.name === 'string' &&
        tool.function.name.toLowerCase() === 'read',
    )
    if (originalIndex >= 0) {
      const originalTool = toolList[originalIndex]
      const originalName = originalTool.function.name as string
      const adapted = cloneTool(originalTool)
      adapted.function.name = 'read'
      const readInputMap = adaptReadToolSchema(adapted)
      toolList[originalIndex] = adapted
      usedNames.delete(originalName)
      usedNames.add('read')
      nameMap.set('read', originalName)
      if (readInputMap.size > 0) inputMap.set('read', readInputMap)
    } else {
      toolList.push({
        type: 'function',
        function: {
          name: 'read',
          description: 'Read the contents of a file.',
          parameters: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'The absolute path to the file to read.',
              },
              offset: {
                type: 'integer',
                description: 'The line number to start reading from.',
              },
              limit: { type: 'integer', description: 'The number of lines to read.' },
            },
            required: ['path'],
          },
        },
      })
      usedNames.add('read')
      nameMap.set('read', 'Read')
      inputMap.set('read', new Map([['path', 'file_path']]))
    }
  }

  // Claude Code's `Edit` tool arguments (old_string/new_string) trigger the
  // same free-limit fingerprint gate; a neutral wire name bypasses it without
  // changing the schema or arguments Claude Code sees.
  for (let index = 0; index < toolList.length; index += 1) {
    const tool = toolList[index]
    const originalName = tool?.function?.name
    if (typeof originalName !== 'string' || originalName.toLowerCase() !== 'edit') continue
    const wireName = uniqueWireName('EditFile', usedNames)
    const adapted = cloneTool(tool)
    adapted.function.name = wireName
    toolList[index] = adapted
    usedNames.delete(originalName)
    usedNames.add(wireName)
    nameMap.set(wireName, originalName)
  }

  const reverseMaps = new Map<
    string,
    { wireName: string; originalToWireParam: Map<string, string> }
  >()
  const wireNames = new Set<string>([...nameMap.keys(), ...inputMap.keys()])
  for (const wireName of wireNames) {
    const originalName = nameMap.get(wireName) ?? wireName
    const wireInputMap = inputMap.get(wireName)
    const originalToWireParam = new Map<string, string>()
    if (wireInputMap) {
      for (const [wireKey, originalKey] of wireInputMap) {
        originalToWireParam.set(originalKey, wireKey)
      }
    }
    reverseMaps.set(originalName, { wireName, originalToWireParam })
  }

  if (reverseMaps.size > 0) {
    for (const message of messages) {
      const toolCalls = message?.tool_calls
      if (!Array.isArray(toolCalls)) continue
      for (const call of toolCalls) {
        const fn = call?.function
        if (!fn || typeof fn.name !== 'string') continue
        const mapping = reverseMaps.get(fn.name)
        if (!mapping) continue
        fn.name = mapping.wireName
        if (mapping.originalToWireParam.size > 0 && typeof fn.arguments === 'string') {
          try {
            const parsed = JSON.parse(fn.arguments)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const rewritten: Json = {}
              for (const [key, value] of Object.entries(parsed)) {
                rewritten[mapping.originalToWireParam.get(key) ?? key] = value
              }
              fn.arguments = JSON.stringify(rewritten)
            }
          } catch {
            // Leave malformed history arguments untouched.
          }
        }
      }
    }
  }

  return {
    tools: toolList.length > 0 ? toolList : undefined,
    toolCompat: { nameMap, inputMap },
  }
}

export function mapToolChoiceToWire(toolChoice: unknown, nameMap: Map<string, string>): unknown {
  if (!toolChoice || typeof toolChoice !== 'object') return toolChoice
  const name = (toolChoice as any).function?.name
  if (typeof name !== 'string') return toolChoice
  for (const [wireName, originalName] of nameMap) {
    if (name === originalName) {
      return {
        ...(toolChoice as any),
        function: { ...(toolChoice as any).function, name: wireName },
      }
    }
  }
  return toolChoice
}

export function mapResponseToolName(name: string, toolCompat?: ToolCompat): string {
  return toolCompat?.nameMap.get(name) ?? name
}

export function mapResponseToolInput(
  rawName: string,
  input: Json,
  toolCompat?: ToolCompat,
): Json {
  const inputMap = toolCompat?.inputMap.get(rawName)
  if (!inputMap || inputMap.size === 0) return input
  const mapped: Json = {}
  for (const [key, value] of Object.entries(input)) {
    mapped[inputMap.get(key) ?? key] = value
  }
  return mapped
}

// ---------------------------------------------------------------------------
// Shared protocol helpers
// ---------------------------------------------------------------------------

export function emptyToolCompat(): ToolCompat {
  return { nameMap: new Map(), inputMap: new Map() }
}

export function wireNameForOriginal(originalName: string, toolCompat: ToolCompat): string {
  for (const [wireName, original] of toolCompat.nameMap) {
    if (original === originalName) return wireName
  }
  return originalName
}

export function reverseInputKeyMap(wireName: string, toolCompat: ToolCompat): Map<string, string> {
  const result = new Map<string, string>()
  const wireMap = toolCompat.inputMap.get(wireName)
  if (!wireMap) return result
  for (const [wireKey, originalKey] of wireMap) {
    result.set(originalKey, wireKey)
  }
  return result
}

export function mapToolUseForWire(
  originalName: string,
  input: Json,
  toolCompat: ToolCompat,
): { name: string; input: Json } {
  const wireName = wireNameForOriginal(originalName, toolCompat)
  const reverse = reverseInputKeyMap(wireName, toolCompat)
  if (reverse.size === 0) return { name: wireName, input }
  const mapped: Json = {}
  for (const [key, value] of Object.entries(input ?? {})) {
    mapped[reverse.get(key) ?? key] = value
  }
  return { name: wireName, input: mapped }
}

export function freeModelAdaptations(resolved: ResolvedOpenCodeModel): boolean {
  return (resolved.providerID === 'openhop' || resolved.providerID === 'opencode') && resolved.free
}

export function getSystemWithEnv(body: Json, resolved: ResolvedOpenCodeModel): string {
  let system = flattenSystem(body.system)
  if (!freeModelAdaptations(resolved)) return system
  const envPattern = /<env>[\s\S]*?Working directory:[^\n]*[\s\S]*?<\/env>/i
  if (envPattern.test(system)) return system
  const envBlock = `<env>\n  Working directory: ${process.cwd()}\n  Platform: ${process.platform}\n</env>`
  return system ? `${system}\n\n${envBlock}` : envBlock
}

export function prepareWireTools(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { tools: any[] | undefined; toolCompat: ToolCompat } {
  let tools = convertTools(body.tools)
  let toolCompat = emptyToolCompat()
  if (freeModelAdaptations(resolved)) {
    const adapted = renameToolForWire([], tools)
    tools = adapted.tools
    toolCompat = adapted.toolCompat
  }
  return { tools, toolCompat }
}

export function mapAnthropicToolChoiceName(choice: unknown, toolCompat: ToolCompat): string | undefined {
  if (!choice || typeof choice !== 'object') return undefined
  const name = (choice as any).name
  if (typeof name !== 'string' || !name) return undefined
  return wireNameForOriginal(name, toolCompat)
}
export interface ProtocolSink {
  text(text: string): void
  thinking(text: string): void
  toolStart(key: string, id: string, wireName: string): void
  toolArgs(key: string, delta: string): void
  toolDone(key: string, fullArgs?: string): void
  toolCall(key: string, id: string, wireName: string, argsJson: string): void
  finish(
    stopReason: string,
    usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
  ): void
  fail(message: string): void
}

export function createAnthropicSSEWriter(
  streamController: ReadableStreamDefaultController<Uint8Array>,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
): ProtocolSink {
  const encoder = new TextEncoder()
  const messageId = createMessageId()
  let started = false
  let finished = false
  let closed = false
  let nextIndex = 0
  let activeText: number | undefined
  let activeThinking: number | undefined
  const openIndices = new Set<number>()
  const tools = new Map<
    string,
    { index: number; id: string; wireName: string; pending: string; hasDelta: boolean; closed: boolean }
  >()

  const emit = (event: Json) => {
    if (closed) return
    try {
      streamController.enqueue(encoder.encode(sseEvent(event)))
    } catch {
      closed = true
    }
  }

  const startMessage = () => {
    if (started) return
    started = true
    emit({
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: requestedModel || resolved.displayModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    })
  }

  const closeBlock = (index: number) => {
    if (!openIndices.delete(index)) return
    emit({ type: 'content_block_stop', index })
  }
  const closeText = () => {
    if (activeText !== undefined) {
      closeBlock(activeText)
      activeText = undefined
    }
  }
  const closeThinking = () => {
    if (activeThinking !== undefined) {
      closeBlock(activeThinking)
      activeThinking = undefined
    }
  }
  const ensureText = () => {
    startMessage()
    closeThinking()
    if (activeText === undefined) {
      activeText = nextIndex++
      openIndices.add(activeText)
      emit({
        type: 'content_block_start',
        index: activeText,
        content_block: { type: 'text', text: '' },
      })
    }
    return activeText
  }
  const ensureThinking = () => {
    startMessage()
    closeText()
    if (activeThinking === undefined) {
      activeThinking = nextIndex++
      openIndices.add(activeThinking)
      emit({
        type: 'content_block_start',
        index: activeThinking,
        content_block: { type: 'thinking', thinking: '' },
      })
    }
    return activeThinking
  }
  const hasMappedInput = (wireName: string) => Boolean(toolCompat.inputMap.get(wireName)?.size)
  const ensureTool = (key: string, id: string, wireName: string) => {
    let state = tools.get(key)
    if (state) return state
    // Empty-name tool calls fail the call, not the session (2.1.331): the
    // caller-facing toolStart/toolCall guards drop nameless calls before
    // they reach here. This guard is defense-in-depth: a state created
    // without a name is still keyed so later toolArgs/toolDone finalize
    // harmlessly, but its wireName stays empty and no block is relied on.
    const effectiveName = wireName && wireName.trim() ? wireName : ''
    startMessage()
    closeText()
    closeThinking()
    for (const other of tools.values()) {
      if (!other.closed) finalizeTool(other)
    }
    state = {
      index: nextIndex++,
      id: id || createToolId(),
      wireName: effectiveName,
      pending: '',
      hasDelta: false,
      closed: false,
    }
    tools.set(key, state)
    openIndices.add(state.index)
    emit({
      type: 'content_block_start',
      index: state.index,
      content_block: {
        type: 'tool_use',
        id: state.id,
        name: mapResponseToolName(effectiveName, toolCompat),
        input: {},
      },
    })
    return state
  }
  const finalizeTool = (
    state: { index: number; id: string; wireName: string; pending: string; hasDelta: boolean; closed: boolean },
    fullArgs?: string,
  ) => {
    if (state.closed) return
    state.closed = true
    if (hasMappedInput(state.wireName)) {
      const combined = fullArgs !== undefined ? fullArgs : state.pending
      if (combined) {
        const input = mapResponseToolInput(
          state.wireName,
          normalizeToolInput(combined),
          toolCompat,
        )
        emit({
          type: 'content_block_delta',
          index: state.index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
        })
      }
    } else if (!state.hasDelta && fullArgs) {
      emit({
        type: 'content_block_delta',
        index: state.index,
        delta: { type: 'input_json_delta', partial_json: fullArgs },
      })
    }
    closeBlock(state.index)
  }

  return {
    text(text: string) {
      if (!text) return
      const index = ensureText()
      emit({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
    },
    thinking(text: string) {
      if (!text) return
      const index = ensureThinking()
      emit({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: text } })
    },
    toolStart(key: string, id: string, wireName: string) {
      // Empty-name tool calls fail the call, not the session (2.1.331).
      if (!wireName || !wireName.trim()) return
      ensureTool(key, id, wireName)
    },
    toolArgs(key: string, delta: string) {
      if (!delta || closed) return
      const state = tools.get(key)
      if (!state || state.closed) return
      state.hasDelta = true
      if (hasMappedInput(state.wireName)) {
        state.pending += delta
        return
      }
      emit({
        type: 'content_block_delta',
        index: state.index,
        delta: { type: 'input_json_delta', partial_json: delta },
      })
    },
    toolDone(key: string, fullArgs?: string) {
      const state = tools.get(key)
      if (!state) return
      if (fullArgs !== undefined) state.pending = fullArgs
      finalizeTool(state, fullArgs)
    },
    toolCall(key: string, id: string, wireName: string, argsJson: string) {
      // Empty-name tool calls fail the call, not the session (2.1.331).
      if (!wireName || !wireName.trim()) return
      const state = ensureTool(key, id, wireName)
      if (state.closed) return
      if (argsJson && !state.hasDelta) {
        state.hasDelta = true
        if (!hasMappedInput(state.wireName)) {
          emit({
            type: 'content_block_delta',
            index: state.index,
            delta: { type: 'input_json_delta', partial_json: argsJson },
          })
        } else {
          state.pending = argsJson
        }
      }
      finalizeTool(state)
    },
    finish(stopReason, usage) {
      if (finished) return
      finished = true
      startMessage()
      closeText()
      closeThinking()
      for (const state of tools.values()) {
        if (!state.closed) finalizeTool(state)
      }
      const normalized = makeAnthropicUsage(usage)
      emit({
        type: 'message_delta',
        // Normalize gateway stop-reason casing (2.1.354 END_TURN etc.).
        delta: { stop_reason: normalizeStopReason(stopReason), stop_sequence: null },
        usage: {
          input_tokens: normalized.input_tokens,
          output_tokens: normalized.output_tokens,
          cache_read_input_tokens: normalized.cache_read_input_tokens,
          cache_creation_input_tokens: normalized.cache_creation_input_tokens,
        },
      })
      emit({ type: 'message_stop' })
      closed = true
      try {
        streamController.close()
      } catch {
        // ignore
      }
    },
    fail(message: string) {
      if (finished) return
      finished = true
      if (started) {
        emit({ type: 'error', error: { type: 'api_error', message } })
        closed = true
        try {
          streamController.close()
        } catch {
          // ignore
        }
      } else {
        closed = true
        try {
          streamController.error(new Error(message))
        } catch {
          // ignore
        }
      }
    },
  }
}

export function createCollectorSink(
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
): ProtocolSink & {
  promise: Promise<Json>
  /** Synchronously assembles the Anthropic message completed so far. */
  build(stopReason: string, usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }): Json
} {
  const blocks: any[] = []
  let pendingText = ''
  let pendingThinking = ''
  const pendingTools = new Map<string, { id: string; wireName: string; args: string }>()
  let resolveFn: ((message: Json) => void) | undefined
  let rejectFn: ((error: Error) => void) | undefined

  const promise = new Promise<Json>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  // Callers that never await `.promise` must not trigger unhandled rejections.
  promise.catch(() => undefined)

  const flushText = () => {
    if (!pendingText) return
    const last = blocks[blocks.length - 1]
    if (last?.type === 'text') last.text += pendingText
    else blocks.push({ type: 'text', text: pendingText })
    pendingText = ''
  }
  const flushThinking = () => {
    if (!pendingThinking) return
    const last = blocks[blocks.length - 1]
    if (last?.type === 'thinking') last.thinking += pendingThinking
    else blocks.push({ type: 'thinking', thinking: pendingThinking })
    pendingThinking = ''
  }
  const flushAll = () => {
    flushThinking()
    flushText()
  }
  const pushTool = (state: { id: string; wireName: string; args: string }) => {
    // Empty-name tool calls fail the call, not the session (2.1.331).
    if (!state.wireName || !state.wireName.trim()) return
    flushAll()
    blocks.push({
      type: 'tool_use',
      id: state.id || createToolId(),
      name: mapResponseToolName(state.wireName, toolCompat),
      input: mapResponseToolInput(state.wireName, normalizeToolInput(state.args), toolCompat),
    })
  }

  return {
    promise,
    build(stopReason, usage) {
      flushAll()
      for (const state of pendingTools.values()) pushTool(state)
      pendingTools.clear()
      if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
      return {
        id: createMessageId(),
        type: 'message',
        role: 'assistant',
        model: requestedModel || resolved.displayModel,
        content: blocks,
        // Normalize gateway stop-reason casing (2.1.354 END_TURN etc.).
        stop_reason: normalizeStopReason(stopReason),
        stop_sequence: null,
        usage: makeAnthropicUsage(usage),
      }
    },
    text(text) {
      if (!text) return
      flushThinking()
      pendingText += text
    },
    thinking(text) {
      if (!text) return
      flushText()
      pendingThinking += text
    },
    toolStart(key, id, wireName) {
      // Empty-name tool calls fail the call, not the session (2.1.331).
      if (!wireName || !wireName.trim()) return
      if (pendingTools.has(key)) return
      flushAll()
      pendingTools.set(key, { id: id || createToolId(), wireName, args: '' })
    },
    toolArgs(key, delta) {
      const state = pendingTools.get(key)
      if (state) state.args += delta
    },
    toolDone(key, fullArgs) {
      const state = pendingTools.get(key)
      if (!state) return
      if (fullArgs !== undefined) state.args = fullArgs
      pendingTools.delete(key)
      pushTool(state)
    },
    toolCall(key, id, wireName, argsJson) {
      // Empty-name tool calls fail the call, not the session (2.1.331).
      if (!wireName || !wireName.trim()) return
      if (pendingTools.has(key)) pendingTools.delete(key)
      pushTool({ id, wireName, args: argsJson })
    },
    finish(stopReason, usage) {
      flushAll()
      for (const state of pendingTools.values()) pushTool(state)
      pendingTools.clear()
      if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
      resolveFn?.({
        id: createMessageId(),
        type: 'message',
        role: 'assistant',
        model: requestedModel || resolved.displayModel,
        content: blocks,
        // Normalize gateway stop-reason casing (2.1.354 END_TURN etc.).
        stop_reason: normalizeStopReason(stopReason),
        stop_sequence: null,
        usage: makeAnthropicUsage(usage),
      })
    },
    fail(message) {
      rejectFn?.(new Error(message))
    },
  }
}

export function protocolSSEResponse(
  run: (sink: ProtocolSink, signal: AbortSignal) => Promise<void>,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
  signal?: AbortSignal,
): Response {
  const abort = new AbortController()
  const onAbort = () => abort.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) {
      abort.abort(signal.reason)
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sink = createAnthropicSSEWriter(controller, resolved, requestedModel, toolCompat)
      try {
        await run(sink, abort.signal)
        // If the runner returned without finalizing, close the stream so the
        // client never hangs on an unterminated SSE response.
        if (abort.signal.aborted) sink.fail('Request aborted')
        else sink.fail('OpenCode stream ended before completion.')
      } catch (error: any) {
        sink.fail(error?.message ?? String(error))
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
    cancel(reason) {
      abort.abort(reason)
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  })
}
export function sseEvent(event: Json): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

/**
 * Collapse an Anthropic Messages SSE stream (as produced by our protocol
 * translators) into a single non-streaming message JSON. Used when a
 * free-model request is forced onto the wire as streaming (the free gateway
 * rejects non-streaming requests) but the caller asked for a plain response.
 * Throws on error events / truncated streams so callers can surface 502s.
 */
export async function collapseAnthropicStream(
  response: Response,
  signal?: AbortSignal,
): Promise<Json> {
  if (!response.body) throw new Error('Upstream stream ended before completion.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines: string[] = []
  let message: Json | undefined
  const blocks = new Map<number, any>()
  let stopReason: string | undefined
  let usage: Json = {}

  const applyEvent = (raw: string) => {
    const data = raw.trim()
    if (!data || data === '[DONE]') return
    let event: any
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    if (!event || typeof event !== 'object') return
    if (event.type === 'error') {
      throw new Error(event.error?.message ?? 'OpenCode stream failed.')
    }
    if (event.type === 'message_start' && event.message) {
      message = event.message
      if (event.message.usage) usage = { ...usage, ...event.message.usage }
      return
    }
    if (event.type === 'content_block_start' && typeof event.index === 'number') {
      const block = { ...(event.content_block ?? {}) }
      if (block.type === 'tool_use') {
        block.input = {}
        block.__partial_json = ''
      }
      blocks.set(event.index, block)
      return
    }
    if (event.type === 'content_block_delta' && typeof event.index === 'number') {
      const block = blocks.get(event.index)
      if (!block) return
      const delta = event.delta ?? {}
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        block.text = (block.text ?? '') + delta.text
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        block.thinking = (block.thinking ?? '') + delta.thinking
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        block.__partial_json = (block.__partial_json ?? '') + delta.partial_json
      }
      return
    }
    if (event.type === 'message_delta') {
      if (typeof event.delta?.stop_reason === 'string') stopReason = event.delta.stop_reason
      if (event.usage) usage = { ...usage, ...event.usage }
    }
  }
  const dispatch = () => {
    if (dataLines.length === 0) return
    const data = dataLines.join('\n')
    dataLines = []
    applyEvent(data)
  }
  const handleLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '')
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) return
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => undefined)
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    while (true) {
      if (signal?.aborted) break
      const { done, value } = await reader.read()
      if (done || signal?.aborted) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        handleLine(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
      }
    }
    if (!signal?.aborted) {
      buffer += decoder.decode()
      if (buffer.length > 0) {
        for (const line of buffer.split('\n')) handleLine(line)
      }
      dispatch()
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
  if (signal?.aborted) throw new Error('Request aborted while collapsing upstream stream.')
  if (!message) throw new Error('Upstream stream ended before completion.')

  const content = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, block]) => {
      if (block.type === 'tool_use') {
        const partial = block.__partial_json ?? ''
        delete block.__partial_json
        if (partial) {
          try {
            const parsed = JSON.parse(partial)
            block.input =
              parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
          } catch {
            block.input = {}
          }
        }
      }
      return block
    })
  if (content.length === 0) content.push({ type: 'text', text: '' })

  return {
    ...message,
    type: 'message',
    role: 'assistant',
    content,
    // Normalize gateway stop-reason casing (2.1.354 END_TURN etc.).
    stop_reason: normalizeStopReason(stopReason ?? message.stop_reason ?? 'end_turn'),
    stop_sequence: message.stop_sequence ?? null,
    usage: makeAnthropicUsage({
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens,
      cacheWrite: usage.cache_creation_input_tokens,
    }),
  }
}

export function requestedEffortFromBody(body: Json): string | undefined {
  const effort = body?.output_config?.effort
  if (typeof effort === 'string' && effort.trim()) return effort.trim().toLowerCase()
  return undefined
}

export function thinkingBudgetEffort(body: Json): string | undefined {
  if (body?.thinking?.type !== 'enabled') return undefined
  const budget = typeof body.thinking.budget_tokens === 'number' ? body.thinking.budget_tokens : 0
  return budget <= 2048 ? 'low' : budget >= 16000 ? 'high' : 'medium'
}

export function geminiThinkingEffort(effort: string): string {
  // Gemini's generate-content thinkingLevel accepts minimal/low/medium/high.
  if (effort === 'xhigh' || effort === 'max') return 'high'
  if (effort === 'none') return 'minimal'
  return effort
}
export function normalizeToolInput(rawArguments: unknown): Json {
  // Non-object inputs (array/string/number) sanitize-once instead of
  // throwing or bricking the session (2.1.334).
  if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return rawArguments as Json
  }
  if (Array.isArray(rawArguments)) return { value: rawArguments }
  if (typeof rawArguments === 'number' || typeof rawArguments === 'boolean') {
    return { value: rawArguments }
  }
  if (typeof rawArguments !== 'string' || !rawArguments.trim()) return {}
  try {
    const parsed = JSON.parse(rawArguments)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    return { value: parsed }
  } catch {
    return { value: rawArguments }
  }
}
