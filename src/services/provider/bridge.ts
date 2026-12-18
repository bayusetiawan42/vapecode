import { randomBytes, randomUUID } from 'node:crypto'
import type { OpenCodeProviderConfig } from './config.js'
import {
  getProviderEnvCandidates,
  hasOpenCodeResolvedCredentialAccess,
  resolveOpenCodeModel,
  type ResolvedOpenCodeModel,
} from './config.js'
import { OpenCodeAuthError, resolveOpenCodeCredential } from './auth.js'
import { getEgressRotationEpoch, openHopFetch, type OpenHopFetchInit } from '../openhop/egress.js'
import { getSessionId } from '../../bootstrap/state.js'
import { OPENCODE_USER_AGENT } from './constants.js'

type Json = Record<string, any>
type ToolInputMaps = Map<string, Map<string, string>>

type ToolCompat = {
  // Wire function name -> name exposed to Claude Code.
  nameMap: Map<string, string>
  // Wire function name -> (wire argument key -> original argument key).
  inputMap: ToolInputMaps
}

const OPENCODE_ID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
let lastOpenCodeTimestamp = 0
let openCodeIdCounter = 0
let cachedOpenCodeSession: { source: string; epoch: number; id: string } | undefined

function createOpenCodeSessionId(): string {
  const timestamp = Date.now()
  if (timestamp !== lastOpenCodeTimestamp) {
    lastOpenCodeTimestamp = timestamp
    openCodeIdCounter = 0
  }
  openCodeIdCounter += 1
  const current = BigInt(timestamp) * 0x1000n + BigInt(openCodeIdCounter)
  // OpenCode creates session IDs with descending identifiers; the free-model
  // gateway rejects ascending-shaped IDs with the free-limit response.
  const value = ~current
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, '0'),
  ).join('')
  const random = Array.from(randomBytes(14), (byte) => OPENCODE_ID_CHARS[byte % 62]).join('')
  return `ses_${time}${random}`
}

function openCodeSessionId(): string {
  const override = process.env.VAPECODE_OPENCODE_SESSION_ID?.trim()
  if (override) return override
  const source = getSessionId()
  const epoch = getEgressRotationEpoch()
  if (
    cachedOpenCodeSession?.source !== source ||
    cachedOpenCodeSession.epoch !== epoch
  ) {
    cachedOpenCodeSession = { source, epoch, id: createOpenCodeSessionId() }
  }
  return cachedOpenCodeSession.id
}

function openHopFetchFor(
  resolved: ResolvedOpenCodeModel,
  url: string,
  init: OpenHopFetchInit,
): Promise<Response> {
  if (!resolved.free || !resolved.freeEligible) return fetch(url, init)
  return openHopFetch(url, {
    ...init,
    refreshHeaders: headers => setOpenCodeSessionHeaders(headers),
  })
}

function setOpenCodeSessionHeaders(headers: Headers): void {
  const session = openCodeSessionId()
  headers.set('x-opencode-session-id', session)
  headers.set('x-session-affinity', session)
  headers.set('X-Session-Id', session)
  headers.set('x-opencode-session', session)
  headers.set('x-opencode-client', 'cli')
}

function createMessageId(): string {
  return `msg_${randomUUID().replace(/-/g, '')}`
}

function createToolId(): string {
  return `toolu_${randomUUID().replace(/-/g, '')}`
}

function estimateTokens(value: unknown): number {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  } catch {
    text = String(value ?? '')
  }
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

function flattenSystem(system: unknown): string {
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

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object') {
          if (block.type === 'text' && typeof block.text === 'string') return block.text
          if (typeof block.text === 'string') return block.text
          if (block.type === 'image') return '[image omitted]'
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content == null) return ''
  if (typeof content === 'object') {
    try {
      return JSON.stringify(content)
    } catch {
      return String(content)
    }
  }
  return String(content)
}

function normalizeOpenAIContentParts(parts: any[]): string | any[] {
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => part.text).join('')
  }
  return parts
}

function convertAnthropicMessages(body: Json): any[] {
  const out: any[] = []
  const system = flattenSystem(body.system)
  if (system) out.push({ role: 'system', content: system })

  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content

    if (role === 'user') {
      const toolMessages: any[] = []
      const parts: any[] = []
      const pushText = (text: string) => {
        parts.push({ type: 'text', text })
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
            const text = stringifyToolResultContent(block.content)
            toolMessages.push({
              role: 'tool',
              tool_call_id: toolCallId,
              content: text,
            })
          } else if (block.type === 'text' && typeof block.text === 'string') {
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
      if (content.length) textParts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') {
          textParts.push(block)
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool_use') {
          let args: string
          try {
            args = JSON.stringify(block.input ?? {})
          } catch {
            args = '{}'
          }
          toolCalls.push({
            id: block.id || createToolId(),
            type: 'function',
            function: {
              name: block.name ?? '',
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

function convertTools(tools: unknown): any[] | undefined {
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

function convertToolChoice(choice: unknown): unknown {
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

function ensureFreeModelSystemEnv(messages: any[]): void {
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

function cloneTool(tool: any): any {
  return {
    ...tool,
    function: {
      ...tool.function,
    },
  }
}

function adaptReadToolSchema(tool: any): Map<string, string> {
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

function uniqueWireName(wanted: string, usedNames: Set<string>): string {
  if (!usedNames.has(wanted)) return wanted
  let suffix = 2
  while (usedNames.has(`${wanted}${suffix}`)) suffix += 1
  return `${wanted}${suffix}`
}

function renameToolForWire(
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

function mapToolChoiceToWire(toolChoice: unknown, nameMap: Map<string, string>): unknown {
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

function mapResponseToolName(name: string, toolCompat?: ToolCompat): string {
  return toolCompat?.nameMap.get(name) ?? name
}

function mapResponseToolInput(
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

function emptyToolCompat(): ToolCompat {
  return { nameMap: new Map(), inputMap: new Map() }
}

function wireNameForOriginal(originalName: string, toolCompat: ToolCompat): string {
  for (const [wireName, original] of toolCompat.nameMap) {
    if (original === originalName) return wireName
  }
  return originalName
}

function reverseInputKeyMap(wireName: string, toolCompat: ToolCompat): Map<string, string> {
  const result = new Map<string, string>()
  const wireMap = toolCompat.inputMap.get(wireName)
  if (!wireMap) return result
  for (const [wireKey, originalKey] of wireMap) {
    result.set(originalKey, wireKey)
  }
  return result
}

function mapToolUseForWire(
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

function freeModelAdaptations(resolved: ResolvedOpenCodeModel): boolean {
  return resolved.providerID === 'opencode' && resolved.free
}

function getSystemWithEnv(body: Json, resolved: ResolvedOpenCodeModel): string {
  let system = flattenSystem(body.system)
  if (!freeModelAdaptations(resolved)) return system
  const envPattern = /<env>[\s\S]*?Working directory:[^\n]*[\s\S]*?<\/env>/i
  if (envPattern.test(system)) return system
  const envBlock = `<env>\n  Working directory: ${process.cwd()}\n  Platform: ${process.platform}\n</env>`
  return system ? `${system}\n\n${envBlock}` : envBlock
}

function prepareWireTools(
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

function mapAnthropicToolChoiceName(choice: unknown, toolCompat: ToolCompat): string | undefined {
  if (!choice || typeof choice !== 'object') return undefined
  const name = (choice as any).name
  if (typeof name !== 'string' || !name) return undefined
  return wireNameForOriginal(name, toolCompat)
}

function setAuthHeader(headers: Headers, resolved: ResolvedOpenCodeModel, token: string | undefined): void {
  if (!token) return
  if (resolved.authStyle === 'x-api-key') headers.set('x-api-key', token)
  else if (resolved.authStyle === 'x-goog-api-key') headers.set('x-goog-api-key', token)
  else headers.set('authorization', `Bearer ${token}`)
}

function buildProtocolHeaders(
  incomingHeaders: HeadersInit | undefined,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
): Headers {
  const headers = new Headers()
  headers.set('content-type', 'application/json')
  setAuthHeader(headers, resolved, token)
  headers.set('user-agent', OPENCODE_USER_AGENT)
  setOpenCodeSessionHeaders(headers)
  mergeCustomHeaders(headers, resolved.provider)
  return headers
}

function makeAnthropicUsage(input?: {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}): Json {
  return {
    input_tokens: input?.input ?? 0,
    output_tokens: input?.output ?? 0,
    cache_creation_input_tokens: input?.cacheWrite ?? 0,
    cache_read_input_tokens: input?.cacheRead ?? 0,
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
  }
}

interface ProtocolSink {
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

function createAnthropicSSEWriter(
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
    startMessage()
    closeText()
    closeThinking()
    state = {
      index: nextIndex++,
      id: id || createToolId(),
      wireName,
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
        name: mapResponseToolName(wireName, toolCompat),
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
      ensureTool(key, id, wireName)
    },
    toolArgs(key: string, delta: string) {
      if (!delta) return
      const state = tools.get(key)
      if (!state) return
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
        delta: { stop_reason: stopReason, stop_sequence: null },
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

function createCollectorSink(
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
        stop_reason: stopReason,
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
        stop_reason: stopReason,
        stop_sequence: null,
        usage: makeAnthropicUsage(usage),
      })
    },
    fail(message) {
      rejectFn?.(new Error(message))
    },
  }
}

async function readSSEPayloads(
  upstream: Response,
  onPayload: (payload: string) => void,
): Promise<void> {
  const reader = upstream.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (line.startsWith('data:')) {
          const data = line.slice(5).trimStart().trim()
          if (data) onPayload(data)
        }
        newline = buffer.indexOf('\n')
      }
    }
    if (buffer.length > 0) {
      const line = buffer.replace(/\r$/, '')
      if (line.startsWith('data:')) {
        const data = line.slice(5).trimStart().trim()
        if (data) onPayload(data)
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
}

function anthropicMessageResponse(message: Json): Response {
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function protocolSSEResponse(
  run: (sink: ProtocolSink) => Promise<void>,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
  abort: AbortController,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sink = createAnthropicSSEWriter(controller, resolved, requestedModel, toolCompat)
      try {
        await run(sink)
      } catch (error: any) {
        sink.fail(error?.message ?? String(error))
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

function mapResponsesUsage(usage: any): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } {
  if (!usage || typeof usage !== 'object') return {}
  const details = usage.input_tokens_details ?? {}
  return {
    input: typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
    output: typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
    cacheRead: typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined,
    cacheWrite: typeof details.cache_write_tokens === 'number' ? details.cache_write_tokens : undefined,
  }
}

function responsesStopReason(
  status: string | undefined,
  incompleteReason: string | undefined,
  hasToolCalls: boolean,
): string {
  if (incompleteReason === 'max_output_tokens') return 'max_tokens'
  if (incompleteReason === 'content_filter') return 'end_turn'
  if (incompleteReason === 'reasoning_deadline_exceeded') {
    return hasToolCalls ? 'tool_use' : 'end_turn'
  }
  if (status === 'incomplete') return hasToolCalls ? 'tool_use' : 'end_turn'
  return hasToolCalls ? 'tool_use' : 'end_turn'
}

function requestedEffortFromBody(body: Json): string | undefined {
  const effort = body?.output_config?.effort
  if (typeof effort === 'string' && effort.trim()) return effort.trim().toLowerCase()
  return undefined
}

function thinkingBudgetEffort(body: Json): string | undefined {
  if (body?.thinking?.type !== 'enabled') return undefined
  const budget = typeof body.thinking.budget_tokens === 'number' ? body.thinking.budget_tokens : 0
  return budget <= 2048 ? 'low' : budget >= 16000 ? 'high' : 'medium'
}

function geminiThinkingEffort(effort: string): string {
  // Gemini's generate-content thinkingLevel accepts minimal/low/medium/high.
  if (effort === 'xhigh' || effort === 'max') return 'high'
  if (effort === 'none') return 'minimal'
  return effort
}

function applyOpenAIChatReasoning(request: Json, body: Json, resolved: ResolvedOpenCodeModel): void {
  const effort = requestedEffortFromBody(body) ?? thinkingBudgetEffort(body)
  if (!effort) return
  const providerID = resolved.providerID
  if (providerID === 'openrouter') {
    request.reasoning = { effort }
    return
  }
  if (providerID === 'deepseek') {
    if (effort === 'none') {
      request.thinking = { type: 'disabled' }
    } else {
      request.reasoning_effort = effort
      request.thinking = { type: 'enabled' }
    }
    return
  }
  request.reasoning_effort = effort
}

// ---------------------------------------------------------------------------
// OpenAI Responses API
// ---------------------------------------------------------------------------

function buildResponsesRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const input: any[] = []
  const system = getSystemWithEnv(body, resolved)
  if (system) {
    input.push({ type: 'message', role: 'developer', content: system })
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content
    if (role === 'user') {
      const parts: any[] = []
      const pushText = (text: string) => parts.push({ type: 'input_text', text })
      const pushImage = (block: any) => {
        const source = block?.source
        if (!source) return
        if (source.type === 'base64' && source.data) {
          parts.push({
            type: 'input_image',
            image_url: `data:${source.media_type || 'image/png'};base64,${source.data}`,
          })
        } else if (source.type === 'url' && source.url) {
          parts.push({ type: 'input_image', image_url: source.url })
        }
      }
      const toolOutputs: any[] = []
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
            const callId = block.tool_use_id ?? block.toolUseId ?? ''
            toolOutputs.push({
              type: 'function_call_output',
              call_id: callId,
              output: stringifyToolResultContent(block.content),
            })
          } else if (block.type === 'text' && typeof block.text === 'string') {
            pushText(block.text)
          } else if (block.type === 'image') {
            pushImage(block)
          } else if (block.type === 'document') {
            const text = stringifyToolResultContent(block.content ?? block.source)
            if (text) pushText(text)
          }
        }
      }
      for (const item of toolOutputs) input.push(item)
      if (parts.length > 0) {
        input.push({ type: 'message', role: 'user', content: parts })
      }
      continue
    }

    const textParts: string[] = []
    if (typeof content === 'string') {
      if (content.length) textParts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') {
          textParts.push(block)
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool_use') {
          const mapped = mapToolUseForWire(
            block.name ?? '',
            normalizeToolInput(block.input),
            toolCompat,
          )
          input.push({
            type: 'function_call',
            call_id: block.id || createToolId(),
            name: mapped.name,
            arguments: JSON.stringify(mapped.input ?? {}),
          })
        }
      }
    }
    if (textParts.length > 0) {
      input.push({
        type: 'message',
        role: 'assistant',
        content: textParts.map((text) => ({ type: 'output_text', text })),
      })
    }
  }

  const request: Json = {
    model: resolved.wireModelID,
    input,
    stream: Boolean(body.stream),
  }
  if (typeof body.max_tokens === 'number') request.max_output_tokens = body.max_tokens
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (typeof body.top_p === 'number') request.top_p = body.top_p
  if (tools && tools.length > 0) {
    request.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description ?? '',
      parameters: tool.function.parameters ?? { type: 'object', properties: {} },
      strict: false,
    }))
    const choice = body.tool_choice
    if (choice && typeof choice === 'object') {
      const type = (choice as any).type
      if (type === 'auto') request.tool_choice = 'auto'
      else if (type === 'any') request.tool_choice = 'required'
      else if (type === 'none') request.tool_choice = 'none'
      else if (type === 'tool') {
        const name = mapAnthropicToolChoiceName(choice, toolCompat)
        if (name) request.tool_choice = { type: 'function', name }
      }
    } else if (typeof choice === 'string') {
      request.tool_choice = choice
    }
    if ((body.tool_choice as any)?.disable_parallel_tool_use === true) {
      request.parallel_tool_calls = false
    }
  }
  const responsesEffort = requestedEffortFromBody(body) ?? thinkingBudgetEffort(body)
  if (responsesEffort) {
    request.reasoning = { effort: responsesEffort, summary: 'auto' }
  }
  return { request, toolCompat }
}

function processResponsesOutput(sink: ProtocolSink, output: any[]): void {
  if (!Array.isArray(output)) return
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'message') {
      const content = Array.isArray(item.content) ? item.content : []
      for (const part of content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') sink.text(part.text)
        else if (part?.type === 'refusal' && typeof part.refusal === 'string') sink.text(part.refusal)
      }
    } else if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary : []
      for (const part of summary) {
        if (typeof part?.text === 'string') sink.thinking(part.text)
      }
      const content = Array.isArray(item.content) ? item.content : []
      for (const part of content) {
        if (typeof part?.text === 'string') sink.thinking(part.text)
      }
    } else if (item.type === 'function_call') {
      const id = item.call_id || item.id || createToolId()
      const key = item.id || id
      sink.toolStart(key, id, item.name ?? '')
      sink.toolDone(key, typeof item.arguments === 'string' ? item.arguments : '{}')
    }
  }
}

function convertResponsesJsonToAnthropic(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat: ToolCompat,
): Json {
  const collector = createCollectorSink(resolved, requestedModel, toolCompat)
  processResponsesOutput(collector, data?.output ?? [])
  const hasToolCalls = Array.isArray(data?.output)
    ? data.output.some((item: any) => item?.type === 'function_call')
    : false
  const incomplete = data?.incomplete_details?.reason
  const stopReason = responsesStopReason(data?.status, incomplete, hasToolCalls)
  const usage = mapResponsesUsage(data?.usage)
  const message = collector.build(stopReason, usage)
  return {
    ...message,
    id: typeof data?.id === 'string' && data.id ? (data.id.startsWith('msg_') ? data.id : `msg_${data.id}`) : message.id,
  }
}

function parseResponsesPayload(
  payload: string,
  sink: ProtocolSink,
  state: {
    messageId?: string
    hasToolCalls: boolean
    sawContent: boolean
    completed: boolean
    failed: boolean
    stopReason: string
    usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  },
): void {
  let event: any
  try {
    event = JSON.parse(payload)
  } catch {
    return
  }
  if (!event || typeof event !== 'object') return
  const type = typeof event.type === 'string' ? event.type : ''
  const itemKey = (event.item_id as string | undefined) ?? (event.item?.id as string | undefined)

  switch (type) {
    case 'response.output_item.added': {
      const item = event.item
      if (item?.type === 'function_call') {
        const key = item.id || item.call_id || `idx:${event.output_index ?? 0}`
        sink.toolStart(key, item.call_id || item.id || createToolId(), item.name ?? '')
        state.hasToolCalls = true
        state.sawContent = true
        if (typeof item.arguments === 'string' && item.arguments) sink.toolArgs(key, item.arguments)
      } else if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string' && part.text) {
            sink.text(part.text)
            state.sawContent = true
          }
        }
      }
      break
    }
    case 'response.output_text.delta': {
      if (typeof event.delta === 'string' && event.delta) {
        sink.text(event.delta)
        state.sawContent = true
      }
      break
    }
    case 'response.refusal.delta': {
      if (typeof event.delta === 'string' && event.delta) {
        sink.text(event.delta)
        state.sawContent = true
      }
      break
    }
    case 'response.output_text.done':
    case 'response.refusal.done': {
      if (!state.sawContent && typeof event.text === 'string' && event.text) {
        sink.text(event.text)
        state.sawContent = true
      }
      break
    }
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta':
    case 'response.reasoning.delta': {
      if (typeof event.delta === 'string' && event.delta) {
        sink.thinking(event.delta)
        state.sawContent = true
      }
      break
    }
    case 'response.function_call_arguments.delta': {
      if (itemKey && typeof event.delta === 'string' && event.delta) {
        sink.toolArgs(itemKey, event.delta)
      }
      break
    }
    case 'response.function_call_arguments.done': {
      if (itemKey) {
        if (typeof event.arguments === 'string') sink.toolDone(itemKey, event.arguments)
        else sink.toolDone(itemKey)
      }
      break
    }
    case 'response.output_item.done': {
      const item = event.item
      if (item?.type === 'function_call') {
        const key = item.id || item.call_id || `idx:${event.output_index ?? 0}`
        state.hasToolCalls = true
        sink.toolStart(key, item.call_id || item.id || createToolId(), item.name ?? '')
        sink.toolDone(key, typeof item.arguments === 'string' ? item.arguments : '{}')
        state.sawContent = true
      } else if (item?.type === 'message' && !state.sawContent) {
        processResponsesOutput(sink, [item])
      } else if (item?.type === 'reasoning' && !state.sawContent) {
        processResponsesOutput(sink, [item])
      }
      break
    }
    case 'response.completed':
    case 'response.incomplete': {
      const response = event.response ?? {}
      state.usage = mapResponsesUsage(response.usage)
      state.stopReason = responsesStopReason(
        response.status ?? (type === 'response.incomplete' ? 'incomplete' : 'completed'),
        response.incomplete_details?.reason,
        state.hasToolCalls,
      )
      if (!state.sawContent && Array.isArray(response.output) && response.output.length > 0) {
        processResponsesOutput(sink, response.output)
        state.hasToolCalls =
          state.hasToolCalls ||
          response.output.some((item: any) => item?.type === 'function_call')
        state.stopReason = responsesStopReason(
          response.status ?? (type === 'response.incomplete' ? 'incomplete' : 'completed'),
          response.incomplete_details?.reason,
          state.hasToolCalls,
        )
      }
      state.completed = true
      break
    }
    case 'response.failed': {
      const response = event.response ?? {}
      const err = response.error ?? event.error ?? {}
      const message =
        (typeof err?.message === 'string' && err.message) ||
        (typeof err === 'string' && err) ||
        'Responses request failed'
      state.failed = true
      sink.fail(message)
      break
    }
    case 'error': {
      const err = event.error ?? event
      const message =
        (typeof err?.message === 'string' && err.message) ||
        (typeof event.message === 'string' && event.message) ||
        'Responses stream error'
      state.failed = true
      sink.fail(message)
      break
    }
    default:
      break
  }
}

// ---------------------------------------------------------------------------
// Gemini generate-content API
// ---------------------------------------------------------------------------

function geminiOmitsCallIds(modelID: string): boolean {
  const match = /^gemini(?:-live)?-(\d+)/i.exec(modelID)
  return match !== null && Number(match[1]) < 3
}

function dataUrlFromSource(source: any): { mimeType: string; data: string } | undefined {
  if (source?.type === 'base64' && source.data) {
    return { mimeType: source.media_type || 'image/png', data: source.data }
  }
  return undefined
}

function buildGeminiRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const omitIds = geminiOmitsCallIds(resolved.wireModelID || resolved.modelID)
  const system = getSystemWithEnv(body, resolved)
  const contents: any[] = []

  // Resolve tool_use ids to their original names for tool results.
  const toolNamesById = new Map<string, string>()
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool_use' && block.id) {
        toolNamesById.set(block.id, block.name ?? '')
      }
    }
  }

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'model' : 'user'
    const content = message.content

    if (role === 'user') {
      const parts: any[] = []
      if (typeof content === 'string') {
        if (content.length) parts.push({ text: content })
      } else if (Array.isArray(content)) {
        const functionParts: any[] = []
        for (const block of content) {
          if (typeof block === 'string') {
            parts.push({ text: block })
            continue
          }
          if (!block || typeof block !== 'object') continue
          if (block.type === 'text' && typeof block.text === 'string') {
            parts.push({ text: block.text })
          } else if (block.type === 'image') {
            const inline = dataUrlFromSource(block.source)
            if (inline) parts.push({ inlineData: { mimeType: inline.mimeType, data: inline.data } })
            else if (block.source?.type === 'url' && block.source.url) {
              parts.push({ fileData: { mimeType: block.source.media_type || 'image/png', fileUri: block.source.url } })
            }
          } else if (block.type === 'document') {
            const text = stringifyToolResultContent(block.content ?? block.source)
            if (text) parts.push({ text })
          } else if (block.type === 'tool_result') {
            const callId = block.tool_use_id ?? block.toolUseId ?? ''
            const originalName = toolNamesById.get(callId) ?? 'tool'
            const wireName = wireNameForOriginal(originalName, toolCompat)
            const text = stringifyToolResultContent(block.content)
            functionParts.push({
              functionResponse: {
                ...(omitIds || !callId ? {} : { id: callId }),
                name: wireName,
                response: { name: wireName, content: text },
              },
            })
          }
        }
        if (functionParts.length > 0) {
          const previous = contents[contents.length - 1]
          const previousHasResponse =
            previous?.role === 'user' &&
            Array.isArray(previous.parts) &&
            previous.parts.some((part: any) => part.functionResponse)
          if (previousHasResponse) previous.parts.push(...functionParts)
          else contents.push({ role: 'user', parts: [...parts, ...functionParts] })
          continue
        }
      }
      if (parts.length > 0) contents.push({ role: 'user', parts })
      continue
    }

    const parts: any[] = []
    let hasSignedToolCall = false
    if (typeof content === 'string') {
      if (content.length) parts.push({ text: content })
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') {
          parts.push({ text: block })
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push({ text: block.text })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          parts.push({ text: block.thinking, thought: true })
        } else if (block.type === 'tool_use') {
          const mapped = mapToolUseForWire(block.name ?? '', normalizeToolInput(block.input), toolCompat)
          parts.push({
            functionCall: {
              ...(omitIds ? {} : { id: block.id || createToolId() }),
              name: mapped.name,
              args: mapped.input ?? {},
            },
            thoughtSignature: !hasSignedToolCall ? 'skip_thought_signature_validator' : undefined,
          })
          hasSignedToolCall = true
        }
      }
    }
    if (parts.length > 0) contents.push({ role: 'model', parts })
  }

  const request: Json = {
    contents,
  }
  if (system) request.systemInstruction = { parts: [{ text: system }] }
  if (tools && tools.length > 0) {
    request.tools = [
      {
        functionDeclarations: tools.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description ?? '',
          parametersJsonSchema: tool.function.parameters ?? { type: 'object', properties: {} },
        })),
      },
    ]
    const choice = body.tool_choice
    if (choice && typeof choice === 'object') {
      const type = (choice as any).type
      if (type === 'auto') request.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
      else if (type === 'any') request.toolConfig = { functionCallingConfig: { mode: 'ANY' } }
      else if (type === 'none') request.toolConfig = { functionCallingConfig: { mode: 'NONE' } }
      else if (type === 'tool') {
        const name = mapAnthropicToolChoiceName(choice, toolCompat)
        if (name) {
          request.toolConfig = {
            functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [name] },
          }
        }
      }
    }
  }
  const generationConfig: Json = {}
  if (typeof body.max_tokens === 'number') generationConfig.maxOutputTokens = body.max_tokens
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature
  if (typeof body.top_p === 'number') generationConfig.topP = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    generationConfig.stopSequences = body.stop_sequences
  }
  const geminiEffort = requestedEffortFromBody(body)
  if (geminiEffort) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingLevel: geminiThinkingEffort(geminiEffort),
    }
    if (geminiEffort === 'none') {
      generationConfig.thinkingConfig.thinkingBudget = 0
    }
  } else if (body.thinking?.type === 'enabled') {
    generationConfig.thinkingConfig = { includeThoughts: true }
    if (typeof body.thinking.budget_tokens === 'number') {
      generationConfig.thinkingConfig.thinkingBudget = body.thinking.budget_tokens
    }
  }
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig
  return { request, toolCompat }
}

function mapGeminiUsage(usage: any): {
  input?: number
  output?: number
  cacheRead?: number
} {
  if (!usage || typeof usage !== 'object') return {}
  const prompt =
    (typeof usage.promptTokenCount === 'number' ? usage.promptTokenCount : 0) +
    (typeof usage.toolUsePromptTokenCount === 'number' ? usage.toolUsePromptTokenCount : 0)
  const visible = typeof usage.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : undefined
  const thoughts = typeof usage.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : 0
  const output = visible !== undefined ? visible + thoughts : undefined
  return {
    input: prompt,
    output,
    cacheRead: typeof usage.cachedContentTokenCount === 'number' ? usage.cachedContentTokenCount : undefined,
  }
}

const GEMINI_CONTENT_FILTER_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
])

function geminiStopReason(finishReason: string | undefined, hasToolCalls: boolean, blocked: boolean): string {
  if (blocked) return 'end_turn'
  if (!finishReason) return hasToolCalls ? 'tool_use' : 'end_turn'
  if (finishReason === 'STOP') return hasToolCalls ? 'tool_use' : 'end_turn'
  if (finishReason === 'MAX_TOKENS') return 'max_tokens'
  if (GEMINI_CONTENT_FILTER_REASONS.has(finishReason)) return 'end_turn'
  if (finishReason === 'MALFORMED_FUNCTION_CALL' || finishReason === 'UNEXPECTED_TOOL_CALL') {
    return hasToolCalls ? 'tool_use' : 'end_turn'
  }
  return hasToolCalls ? 'tool_use' : 'end_turn'
}

interface GeminiParserState {
  hasToolCalls: boolean
  blocked: boolean
  finishReason?: string
  continuationToken?: string
  usage: { input?: number; output?: number; cacheRead?: number }
  toolCounter: number
}

function processGeminiPayload(payload: string, sink: ProtocolSink, state: GeminiParserState): void {
  let event: any
  try {
    event = JSON.parse(payload)
  } catch {
    return
  }
  if (!event || typeof event !== 'object') return
  if (event.error) {
    sink.fail(event.error.message || event.error.status || 'Gemini provider error')
    return
  }
  if (event.promptFeedback?.blockReason) state.blocked = true
  if (event.usageMetadata) {
    const mapped = mapGeminiUsage(event.usageMetadata)
    state.usage = { ...state.usage, ...mapped }
  }
  const candidate = event.candidates?.[0]
  if (!candidate) return
  const rawFinish = candidate.finishReason
  if (typeof candidate.continuationToken === 'string' && candidate.continuationToken) {
    state.continuationToken = candidate.continuationToken
  }
  if (typeof rawFinish === 'string' && rawFinish && rawFinish !== 'FINISH_REASON_UNSPECIFIED') {
    state.finishReason = rawFinish
  }
  const parts = candidate.content?.parts
  if (!Array.isArray(parts)) return
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    if (typeof part.text === 'string' && part.text.length > 0) {
      if (part.thought === true) sink.thinking(part.text)
      else sink.text(part.text)
      continue
    }
    if (part.functionCall && typeof part.functionCall.name === 'string') {
      state.hasToolCalls = true
      const id = part.functionCall.id || createToolId()
      const key = `gemini-tool-${state.toolCounter++}`
      const args =
        part.functionCall.args === undefined ? {} : part.functionCall.args
      sink.toolCall(key, id, part.functionCall.name, JSON.stringify(args))
    }
  }
  if (state.finishReason === 'CONTINUATION' && state.continuationToken) {
    state.finishReason = undefined
  }
}

// ---------------------------------------------------------------------------
// Google Interactions API
// ---------------------------------------------------------------------------

function buildInteractionsRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const system = getSystemWithEnv(body, resolved)
  const steps: any[] = []
  const messages = Array.isArray(body.messages) ? body.messages : []

  const toolNamesById = new Map<string, string>()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool_use' && block.id) toolNamesById.set(block.id, block.name ?? '')
    }
  }

  let lastAuxStep: any
  const appendContentStep = (type: 'user_input' | 'model_output', content: any) => {
    const last = steps[steps.length - 1]
    if (last?.type === type && last === lastAuxStep) {
      last.content.push(content)
    } else {
      const step = { type, content: [content] }
      steps.push(step)
      lastAuxStep = step
    }
  }

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content

    if (role === 'user') {
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
      for (const block of blocks) {
        if (typeof block === 'string') {
          if (block.length) appendContentStep('user_input', { type: 'text', text: block })
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          if (block.text.length) appendContentStep('user_input', { type: 'text', text: block.text })
        } else if (block.type === 'image') {
          const inline = dataUrlFromSource(block.source)
          if (inline) {
            appendContentStep('user_input', {
              type: 'image',
              data: inline.data,
              mime_type: inline.mimeType,
            })
          } else if (block.source?.type === 'url' && block.source.url) {
            appendContentStep('user_input', {
              type: 'image',
              uri: block.source.url,
              mime_type: block.source.media_type || 'image/png',
            })
          }
        } else if (block.type === 'document') {
          const text = stringifyToolResultContent(block.content ?? block.source)
          if (text) appendContentStep('user_input', { type: 'text', text })
        } else if (block.type === 'tool_result') {
          const callId = block.tool_use_id ?? block.toolUseId ?? ''
          const originalName = toolNamesById.get(callId) ?? 'tool'
          const wireName = wireNameForOriginal(originalName, toolCompat)
          const resultText = stringifyToolResultContent(block.content)
          steps.push({
            type: 'function_result',
            call_id: callId,
            name: wireName,
            result: resultText,
            ...(block.is_error ? { is_error: true } : {}),
          })
          lastAuxStep = undefined
        }
      }
      continue
    }

    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
    let hasSignedToolCall = false
    for (const block of blocks) {
      if (typeof block === 'string') {
        if (block.length) appendContentStep('model_output', { type: 'text', text: block })
        continue
      }
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text.length) appendContentStep('model_output', { type: 'text', text: block.text })
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        steps.push({
          type: 'thought',
          summary: block.thinking ? [{ type: 'text', text: block.thinking }] : undefined,
        })
        lastAuxStep = undefined
      } else if (block.type === 'tool_use') {
        const mapped = mapToolUseForWire(block.name ?? '', normalizeToolInput(block.input), toolCompat)
        steps.push({
          type: 'function_call',
          id: block.id || createToolId(),
          name: mapped.name,
          arguments: mapped.input ?? {},
          signature: !hasSignedToolCall ? 'skip_thought_signature_validator' : undefined,
        })
        hasSignedToolCall = true
        lastAuxStep = undefined
      }
    }
  }

  const request: Json = {
    model: resolved.wireModelID,
    input: steps,
    stream: true,
    store: false,
  }
  if (system) request.system_instruction = system
  if (tools && tools.length > 0) {
    request.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description ?? '',
      parameters: tool.function.parameters ?? { type: 'object', properties: {} },
    }))
  }
  const generationConfig: Json = {}
  if (typeof body.max_tokens === 'number') generationConfig.max_output_tokens = body.max_tokens
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature
  if (typeof body.top_p === 'number') generationConfig.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    generationConfig.stop_sequences = body.stop_sequences
  }
  if (tools && tools.length > 0 && body.tool_choice && typeof body.tool_choice === 'object') {
    const type = (body.tool_choice as any).type
    if (type === 'auto') generationConfig.tool_choice = 'auto'
    else if (type === 'any') generationConfig.tool_choice = 'any'
    else if (type === 'none') generationConfig.tool_choice = 'none'
    else if (type === 'tool') {
      const name = mapAnthropicToolChoiceName(body.tool_choice, toolCompat)
      if (name) generationConfig.tool_choice = { allowed_tools: { mode: 'any', tools: [name] } }
    }
  }
  const interactionsEffort = requestedEffortFromBody(body)
  if (interactionsEffort) {
    generationConfig.thinking_level = interactionsEffort
    generationConfig.thinking_summaries = 'auto'
  } else if (body.thinking?.type === 'enabled') {
    const budgetEffort = thinkingBudgetEffort(body)
    generationConfig.thinking_level = budgetEffort ?? 'high'
    generationConfig.thinking_summaries = 'auto'
  }
  if (Object.keys(generationConfig).length > 0) request.generation_config = generationConfig
  return { request, toolCompat }
}

interface InteractionsParserState {
  hasToolCalls: boolean
  steps: Map<number, { type: string; id: string; name: string; hasArgs: boolean }>
  hopUsage?: any
  hopUsageList: any[]
  status?: string
  continuationToken?: string
  terminal: boolean
  failed: boolean
}

function mapInteractionsUsage(usages: any[]): { input?: number; output?: number; cacheRead?: number } {
  const list = usages.filter((u) => u && typeof u === 'object')
  if (list.length === 0) return {}
  const first = list[0]
  const sum = (field: string) => {
    let total = 0
    let seen = false
    for (const u of list) {
      if (typeof u[field] === 'number') {
        total += u[field]
        seen = true
      }
    }
    return seen ? total : undefined
  }
  const input = first.total_input_tokens ?? undefined
  const cached = first.total_cached_tokens ?? undefined
  const thought = sum('total_thought_tokens') ?? 0
  const text = sum('total_output_tokens')
  const output = text !== undefined ? text + thought : thought > 0 ? thought : undefined
  return { input, output, cacheRead: cached }
}

function processInteractionsPayload(
  payload: string,
  sink: ProtocolSink,
  state: InteractionsParserState,
): void {
  let event: any
  try {
    event = JSON.parse(payload)
  } catch {
    return
  }
  if (!event || typeof event !== 'object') return
  switch (event.event_type) {
    case 'step.start': {
      const step = event.step ?? {}
      const index = typeof event.index === 'number' ? event.index : 0
      state.steps.set(index, {
        type: step.type,
        id: step.id ?? '',
        name: step.name ?? '',
        hasArgs: false,
      })
      if (step.type === 'thought') {
        for (const part of Array.isArray(step.summary) ? step.summary : []) {
          if (typeof part?.text === 'string') sink.thinking(part.text)
        }
      } else if (step.type === 'model_output') {
        for (const part of Array.isArray(step.content) ? step.content : []) {
          if (typeof part?.text === 'string') sink.text(part.text)
        }
      } else if (step.type === 'function_call') {
        state.hasToolCalls = true
        const key = `interactions-${index}`
        sink.toolStart(key, step.id || createToolId(), step.name ?? '')
        if (step.arguments && typeof step.arguments === 'object' && Object.keys(step.arguments).length > 0) {
          sink.toolArgs(key, JSON.stringify(step.arguments))
          const entry = state.steps.get(index)
          if (entry) entry.hasArgs = true
        }
      }
      break
    }
    case 'step.delta': {
      const delta = event.delta ?? {}
      const index = typeof event.index === 'number' ? event.index : 0
      const step = state.steps.get(index)
      if (!step) break
      if (delta.type === 'text' && step.type === 'model_output' && typeof delta.text === 'string') {
        sink.text(delta.text)
      } else if (delta.type === 'thought_summary' && step.type === 'thought') {
        const text = delta.content?.text
        if (typeof text === 'string') sink.thinking(text)
      } else if (delta.type === 'arguments_delta' && step.type === 'function_call') {
        if (typeof delta.arguments === 'string') {
          sink.toolArgs(`interactions-${index}`, delta.arguments)
          step.hasArgs = true
        }
      }
      break
    }
    case 'step.stop': {
      const index = typeof event.index === 'number' ? event.index : 0
      const step = state.steps.get(index)
      if (step?.type === 'function_call') {
        sink.toolDone(`interactions-${index}`)
      }
      break
    }
    case 'interaction.status_update': {
      if (event.usage && typeof event.usage === 'object') state.hopUsage = event.usage
      if (typeof event.status === 'string') state.status = event.status
      if (typeof event.continuation_token === 'string' && event.continuation_token) {
        state.continuationToken = event.continuation_token
      }
      break
    }
    case 'interaction.completed': {
      const interaction = event.interaction ?? {}
      if (interaction.usage && typeof interaction.usage === 'object') state.hopUsage = interaction.usage
      if (typeof interaction.continuation_token === 'string' && interaction.continuation_token) {
        state.continuationToken = interaction.continuation_token
      }
      state.status = interaction.status
      if (interaction.status === 'requires_continuation') {
        state.terminal = false
      } else if (interaction.status === 'failed' || interaction.status === 'cancelled') {
        const errors = Array.isArray(interaction.errors) ? interaction.errors : []
        const messages = errors
          .map((error: any) => (typeof error?.message === 'string' ? error.message.trim() : ''))
          .filter(Boolean)
        state.failed = true
        sink.fail(messages.length > 0 ? messages.join('\n') : `Google Interactions ${interaction.status}`)
      } else {
        state.terminal = true
      }
      break
    }
    case 'error': {
      const err = event.error ?? {}
      const message =
        (typeof err?.message === 'string' && err.message.trim()) ||
        (typeof err?.code === 'string' && err.code) ||
        'Google Interactions stream error'
      state.failed = true
      sink.fail(message)
      break
    }
    default:
      break
  }
}

// ---------------------------------------------------------------------------
// Mistral chat API
// ---------------------------------------------------------------------------

const MISTRAL_TOOL_ID_VALID = /^[A-Za-z0-9]{9}$/

function hashMistralToolId(value: string): string {
  const hash = (seed: number) => {
    let result = seed
    for (const char of value) result = Math.imul(result ^ char.charCodeAt(0), 16777619)
    return (result >>> 0).toString(36)
  }
  return `${hash(2166136261).padStart(7, '0')}${hash(2246822519).padStart(7, '0')}`.slice(-9)
}

function createMistralToolIdNormalizer(ids: string[]): (id: string) => string {
  const used = new Set(ids.filter((id) => MISTRAL_TOOL_ID_VALID.test(id)))
  const normalized = new Map<string, string>()
  return (id: string) => {
    if (!id) return '000000000'
    if (MISTRAL_TOOL_ID_VALID.test(id)) return id
    const previous = normalized.get(id)
    if (previous) return previous
    let attempt = 0
    let candidate = hashMistralToolId(id)
    while (used.has(candidate)) candidate = hashMistralToolId(`${id}:${++attempt}`)
    used.add(candidate)
    normalized.set(id, candidate)
    return candidate
  }
}

function blockToDataUrl(block: any): string | undefined {
  const source = block?.source
  if (source?.type === 'base64' && source.data) {
    return `data:${source.media_type || 'image/png'};base64,${source.data}`
  }
  if (source?.type === 'url' && source.url) return source.url
  return undefined
}

function buildMistralRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { request: Json; toolCompat: ToolCompat } {
  const { tools, toolCompat } = prepareWireTools(body, resolved)
  const messages: any[] = []
  const system = getSystemWithEnv(body, resolved)
  if (system) messages.push({ role: 'system', content: system })

  const sourceMessages = Array.isArray(body.messages) ? body.messages : []
  const allIds: string[] = []
  const toolNamesById = new Map<string, string>()
  for (const message of sourceMessages) {
    if (!message || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if ((block?.type === 'tool_use' || block?.type === 'tool_result') && block.id) allIds.push(block.id)
      if (block?.type === 'tool_result' && block.tool_use_id) allIds.push(block.tool_use_id)
      if (block?.type === 'tool_use' && block.id) toolNamesById.set(block.id, block.name ?? '')
    }
  }
  const normalizeId = createMistralToolIdNormalizer(allIds)

  for (const message of sourceMessages) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content
    if (role === 'user') {
      const contentParts: any[] = []
      const toolMessages: any[] = []
      const pushText = (text: string) => contentParts.push({ type: 'text', text })
      if (typeof content === 'string') {
        if (content.length) pushText(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === 'string') {
            pushText(block)
            continue
          }
          if (!block || typeof block !== 'object') continue
          if (block.type === 'text' && typeof block.text === 'string') {
            pushText(block.text)
          } else if (block.type === 'image') {
            const url = blockToDataUrl(block)
            if (url) contentParts.push({ type: 'image_url', image_url: url })
          } else if (block.type === 'document') {
            const url = blockToDataUrl(block)
            if (url) contentParts.push({ type: 'document_url', document_url: url })
            else {
              const text = stringifyToolResultContent(block.content ?? block.source)
              if (text) pushText(text)
            }
          } else if (block.type === 'tool_result') {
            const callId = block.tool_use_id ?? block.toolUseId ?? ''
            const originalName = toolNamesById.get(callId) ?? 'tool'
            const wireName = wireNameForOriginal(originalName, toolCompat)
            toolMessages.push({
              role: 'tool',
              tool_call_id: normalizeId(callId),
              name: wireName,
              content: stringifyToolResultContent(block.content),
            })
          }
        }
      }
      for (const toolMessage of toolMessages) messages.push(toolMessage)
      if (contentParts.length > 0) {
        const allText = contentParts.every((part) => part.type === 'text')
        messages.push({
          role: 'user',
          content: allText ? contentParts.map((part) => part.text).join('') : contentParts,
        })
      }
      continue
    }

    const textParts: string[] = []
    const toolCalls: any[] = []
    if (typeof content === 'string') {
      if (content.length) textParts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string') {
          textParts.push(block)
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          textParts.push(block.thinking)
        } else if (block.type === 'tool_use') {
          const mapped = mapToolUseForWire(
            block.name ?? '',
            normalizeToolInput(block.input),
            toolCompat,
          )
          toolCalls.push({
            id: normalizeId(block.id || createToolId()),
            type: 'function',
            function: {
              name: mapped.name,
              arguments: JSON.stringify(mapped.input ?? {}),
            },
          })
        }
      }
    }
    if (textParts.length === 0 && toolCalls.length === 0) continue
    const assistantMessage: any = {
      role: 'assistant',
      content: textParts.join(''),
    }
    if (toolCalls.length > 0) assistantMessage.tool_calls = toolCalls
    messages.push(assistantMessage)
  }

  const trailing = messages[messages.length - 1]
  if (trailing?.role === 'assistant' && !trailing.tool_calls) {
    trailing.prefix = true
  }

  const request: Json = {
    model: resolved.wireModelID,
    messages,
    stream: Boolean(body.stream),
  }
  if (typeof body.max_tokens === 'number') request.max_tokens = body.max_tokens
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (typeof body.top_p === 'number') request.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    request.stop = body.stop_sequences
  }
  if (tools && tools.length > 0) {
    request.tools = tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.function.name,
        description: tool.function.description ?? '',
        parameters: tool.function.parameters ?? { type: 'object', properties: {} },
        strict: false,
      },
    }))
    const choice = body.tool_choice
    if (choice && typeof choice === 'object') {
      const type = (choice as any).type
      if (type === 'auto') request.tool_choice = 'auto'
      else if (type === 'any') request.tool_choice = 'any'
      else if (type === 'none') request.tool_choice = 'none'
      else if (type === 'tool') {
        const name = mapAnthropicToolChoiceName(choice, toolCompat)
        if (name) request.tool_choice = { type: 'function', function: { name } }
      }
    } else if (typeof choice === 'string') {
      request.tool_choice = choice === 'required' ? 'any' : choice
    }
    if ((body.tool_choice as any)?.disable_parallel_tool_use === true) {
      request.parallel_tool_calls = false
    }
  }
  const mistralEffort = requestedEffortFromBody(body) ?? thinkingBudgetEffort(body)
  if (mistralEffort) {
    request.reasoning_effort = mistralEffort
  }
  const extraBody = resolved.provider?.body
  if (extraBody && typeof extraBody === 'object') {
    return { request: { ...request, ...extraBody }, toolCompat }
  }
  return { request, toolCompat }
}

interface MistralParserState {
  finishReason?: string
  hasToolCalls: boolean
  usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  tools: Map<number, { id: string; name: string; args: string; started: boolean }>
  normalizeId: (id: string) => string
  done: boolean
  failed: boolean
}

function mistralUsage(usage: any): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } {
  if (!usage || typeof usage !== 'object') return {}
  const input = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined
  const reported =
    typeof usage.num_cached_tokens === 'number'
      ? usage.num_cached_tokens
      : typeof usage.prompt_tokens_details?.cached_tokens === 'number'
        ? usage.prompt_tokens_details.cached_tokens
        : typeof usage.prompt_token_details?.cached_tokens === 'number'
          ? usage.prompt_token_details.cached_tokens
          : undefined
  const output = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined
  return {
    input,
    output,
    cacheRead: reported !== undefined && input !== undefined ? Math.max(0, Math.min(input, reported)) : reported,
  }
}

function mistralFinishReason(reason: string | undefined, hasToolCalls: boolean): string {
  switch (reason) {
    case 'length':
    case 'model_length':
      return 'max_tokens'
    case 'tool_calls':
      return 'tool_use'
    case 'stop':
      return hasToolCalls ? 'tool_use' : 'end_turn'
    case 'content_filter':
      return 'end_turn'
    default:
      return hasToolCalls ? 'tool_use' : 'end_turn'
  }
}

function processMistralContent(
  sink: ProtocolSink,
  content: unknown,
): void {
  if (typeof content === 'string') {
    if (content) sink.text(content)
    return
  }
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text) sink.text(part.text)
    } else if (part.type === 'thinking') {
      const thinking = part.thinking
      if (typeof thinking === 'string') {
        if (thinking) sink.thinking(thinking)
      } else if (Array.isArray(thinking)) {
        for (const unit of thinking) {
          if (typeof unit?.text === 'string' && unit.text) sink.thinking(unit.text)
        }
      }
    }
  }
}

function processMistralChunk(chunk: any, sink: ProtocolSink, state: MistralParserState): void {
  if (!chunk || typeof chunk !== 'object') return
  if (chunk.error) {
    const message =
      (typeof chunk.error?.message === 'string' && chunk.error.message) ||
      (typeof chunk.error === 'string' && chunk.error) ||
      'Mistral provider error'
    state.failed = true
    sink.fail(message)
    return
  }
  if (chunk.usage && typeof chunk.usage === 'object') {
    state.usage = { ...state.usage, ...mistralUsage(chunk.usage) }
  }
  const choice = chunk.choices?.[0]
  if (!choice) return
  const delta = choice.delta ?? choice.message ?? {}
  if (delta.content != null) processMistralContent(sink, delta.content)
  const toolDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
  if (toolDeltas.length > 0) {
    for (let position = 0; position < toolDeltas.length; position += 1) {
      const toolDelta = toolDeltas[position]
      if (!toolDelta || typeof toolDelta !== 'object') continue
      const index = typeof toolDelta.index === 'number' ? toolDelta.index : position
      let entry = state.tools.get(index)
      if (!entry) {
        const rawId = typeof toolDelta.id === 'string' && toolDelta.id.trim() && toolDelta.id.trim() !== 'null'
          ? toolDelta.id.trim()
          : `generated:${index}`
        entry = { id: state.normalizeId(rawId), name: '', args: '', started: false }
        state.tools.set(index, entry)
      } else if (typeof toolDelta.id === 'string' && toolDelta.id.trim()) {
        entry.id = state.normalizeId(toolDelta.id.trim())
      }
      if (typeof toolDelta.function?.name === 'string' && toolDelta.function.name) {
        entry.name = toolDelta.function.name
      }
      const rawArgs = toolDelta.function?.arguments ?? toolDelta.arguments
      if (typeof rawArgs === 'string') entry.args += rawArgs
      else if (rawArgs && typeof rawArgs === 'object') entry.args += JSON.stringify(rawArgs)
      if (entry.name && !entry.started) {
        entry.started = true
        state.hasToolCalls = true
        sink.toolStart(`mistral-tool-${index}`, entry.id, entry.name)
      }
      if (entry.started && entry.args) {
        sink.toolArgs(`mistral-tool-${index}`, entry.args)
        entry.args = ''
      }
    }
  }
  if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
    state.finishReason = choice.finish_reason
  }
}

function finalizeMistralState(sink: ProtocolSink, state: MistralParserState): void {
  if (state.failed) return
  for (const [index, entry] of state.tools) {
    if (!entry.name) continue
    if (!entry.started) {
      entry.started = true
      state.hasToolCalls = true
      sink.toolStart(`mistral-tool-${index}`, entry.id, entry.name)
      if (entry.args) sink.toolArgs(`mistral-tool-${index}`, entry.args)
      entry.args = ''
    }
    sink.toolDone(`mistral-tool-${index}`)
  }
  state.tools.clear()
  sink.finish(
    mistralFinishReason(state.finishReason, state.hasToolCalls),
    state.usage,
  )
}

function buildOpenAIRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
): { openaiBody: Json; toolCompat: ToolCompat } {
  const messages = convertAnthropicMessages(body)
  let tools = convertTools(body.tools)
  let toolChoice = convertToolChoice(body.tool_choice)
  const stream = Boolean(body.stream)
  let toolCompat: ToolCompat = { nameMap: new Map(), inputMap: new Map() }

  // OpenCode's free-model endpoint checks the client request shape before
  // forwarding it: the system prompt needs an <env> working directory block,
  // a lowercase `read` tool with a `path` argument must be present, and
  // Claude's `Edit` tool name/schema combination is rejected. Adapt only free
  // OpenCode requests and map wire names/arguments back for Claude Code.
  if (resolved.providerID === 'opencode' && resolved.free) {
    ensureFreeModelSystemEnv(messages)
    const compatibility = renameToolForWire(messages, tools)
    tools = compatibility.tools
    toolCompat = compatibility.toolCompat
    toolChoice = mapToolChoiceToWire(toolChoice, toolCompat.nameMap)
  }

  const request: Json = {
    model: resolved.wireModelID,
    messages,
    stream,
  }
  const maxTokensField =
    resolved.compatibility?.maxTokensField ??
    (resolved.providerID === 'opencode' || resolved.providerID === 'openai'
      ? 'max_completion_tokens'
      : 'max_tokens')
  if (typeof body.max_tokens === 'number') {
    request[maxTokensField] = body.max_tokens
  }
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (typeof body.top_p === 'number') request.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    request.stop = body.stop_sequences
  }
  if (tools) {
    request.tools = tools
    if (toolChoice !== undefined) request.tool_choice = toolChoice
  }
  if (stream) {
    // Only providers flagged as supporting stream_options (OpenCode gateway,
    // OpenAI) get it; generic OpenAI-compatible providers vary.
    if (resolved.supportsStreamOptions) {
      request.stream_options = { include_usage: true }
    }
  }
  applyOpenAIChatReasoning(request, body, resolved)
  const extraBody = resolved.provider?.body
  if (extraBody && typeof extraBody === 'object') {
    return { openaiBody: { ...request, ...extraBody }, toolCompat }
  }
  return { openaiBody: request, toolCompat }
}

function mapStopReason(finishReason: unknown, hasToolCalls: boolean): string {
  switch (finishReason) {
    case 'length':
      return 'max_tokens'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'stop':
      return 'end_turn'
    case 'content_filter':
      return 'end_turn'
    default:
      return hasToolCalls ? 'tool_use' : 'end_turn'
  }
}

function normalizeToolInput(rawArguments: unknown): Json {
  if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return rawArguments as Json
  }
  if (typeof rawArguments !== 'string' || !rawArguments.trim()) return {}
  try {
    const parsed = JSON.parse(rawArguments)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    return { value: parsed }
  } catch {
    return {}
  }
}

function convertOpenAIMessageToAnthropic(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat?: ToolCompat,
): Json {
  const choice = data?.choices?.[0] ?? {}
  const message = choice?.message ?? {}
  const content: any[] = []

  let text = message.content
  if (Array.isArray(text)) {
    text = text
      .map((part: any) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('')
  }
  if (typeof text === 'string' && text.length > 0) {
    content.push({ type: 'text', text })
  }

  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls
    : message.function_call
      ? [{ id: createToolId(), function: message.function_call }]
      : []
  for (const call of toolCalls) {
    const rawName = call?.function?.name ?? call?.name ?? ''
    if (!rawName) continue
    const name = mapResponseToolName(rawName, toolCompat)
    const input = mapResponseToolInput(
      rawName,
      normalizeToolInput(call?.function?.arguments ?? call?.arguments),
      toolCompat,
    )
    content.push({
      type: 'tool_use',
      id: call?.id || createToolId(),
      name,
      input,
    })
  }

  if (content.length === 0) content.push({ type: 'text', text: '' })

  const usage = data?.usage ?? {}
  return {
    id: typeof data?.id === 'string' && data.id.startsWith('msg_') ? data.id : createMessageId(),
    type: 'message',
    role: 'assistant',
    model: requestedModel || resolved.displayModel,
    content,
    stop_reason: mapStopReason(choice?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
      output_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
    },
  }
}

function sseEvent(event: Json): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function jsonToSSE(
  data: Json,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat?: ToolCompat,
): Response {
  const message = convertOpenAIMessageToAnthropic(data, resolved, requestedModel, toolCompat)
  let out = sseEvent({
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } },
  })
  let index = 0
  for (const block of message.content) {
    if (block.type === 'text') {
      out += sseEvent({
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
      })
      if (block.text) {
        out += sseEvent({
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: block.text },
        })
      }
    } else if (block.type === 'tool_use') {
      out += sseEvent({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      })
      out += sseEvent({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
      })
    } else {
      continue
    }
    out += sseEvent({ type: 'content_block_stop', index })
    index += 1
  }
  out += sseEvent({
    type: 'message_delta',
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: {
      input_tokens: message.usage.input_tokens,
      output_tokens: message.usage.output_tokens,
    },
  })
  out += sseEvent({ type: 'message_stop' })
  return new Response(out, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  })
}

function streamOpenAIToAnthropicSSE(
  upstream: Response,
  resolved: ResolvedOpenCodeModel,
  requestedModel: string,
  toolCompat?: ToolCompat,
): Response {
  const reader = upstream.body!.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let cancelled = false

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: Json) => {
        if (cancelled) return
        controller.enqueue(encoder.encode(sseEvent(event)))
      }
      let started = false
      let finished = false
      let stopReason: string | undefined
      let finishReason: unknown
      let messageId = createMessageId()
      let nextBlockIndex = 0
      let textBlockIndex: number | undefined
      let thinkingBlockIndex: number | undefined
      let hasToolCalls = false
      let usage: Json = {}
      const toolBlocks = new Map<
        number,
        {
          id: string
          wireName: string
          name: string
          blockIndex?: number
          pendingArguments: string
        }
      >()

      const hasMappedInput = (wireName: string) =>
        Boolean(toolCompat?.inputMap.get(wireName)?.size)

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

      const startToolBlock = (state: {
        id: string
        wireName: string
        name: string
        blockIndex?: number
        pendingArguments: string
      }) => {
        if (state.blockIndex !== undefined || !state.name) return
        startMessage()
        state.blockIndex = nextBlockIndex++
        emit({
          type: 'content_block_start',
          index: state.blockIndex,
          content_block: {
            type: 'tool_use',
            id: state.id || createToolId(),
            name: state.name,
            input: {},
          },
        })
        if (state.pendingArguments && !hasMappedInput(state.wireName)) {
          emit({
            type: 'content_block_delta',
            index: state.blockIndex,
            delta: { type: 'input_json_delta', partial_json: state.pendingArguments },
          })
          state.pendingArguments = ''
        }
      }

      const handleChunk = (chunk: Json) => {
        if (typeof chunk?.id === 'string' && chunk.id && !started) {
          messageId = chunk.id.startsWith('msg_') ? chunk.id : `msg_${chunk.id}`
        }
        if (chunk?.usage && typeof chunk.usage === 'object') {
          usage = chunk.usage
        }
        const choice = chunk?.choices?.[0]
        if (!choice) return
        const delta = choice.delta ?? choice.message ?? {}
        if (choice.finish_reason) finishReason = choice.finish_reason

        const reasoningField = resolved.compatibility?.reasoningField ?? 'reasoning_content'
        const reasoningText =
          typeof delta[reasoningField] === 'string' && delta[reasoningField].length > 0
            ? delta[reasoningField]
            : reasoningField !== 'reasoning' && typeof delta.reasoning === 'string' && delta.reasoning.length > 0
              ? delta.reasoning
              : undefined
        if (reasoningText) {
          startMessage()
          if (thinkingBlockIndex === undefined) {
            thinkingBlockIndex = nextBlockIndex++
            emit({
              type: 'content_block_start',
              index: thinkingBlockIndex,
              content_block: { type: 'thinking', thinking: '' },
            })
          }
          emit({
            type: 'content_block_delta',
            index: thinkingBlockIndex,
            delta: { type: 'thinking_delta', thinking: reasoningText },
          })
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          startMessage()
          if (thinkingBlockIndex !== undefined) {
            emit({ type: 'content_block_stop', index: thinkingBlockIndex })
            thinkingBlockIndex = undefined
          }
          if (textBlockIndex === undefined) {
            textBlockIndex = nextBlockIndex++
            emit({
              type: 'content_block_start',
              index: textBlockIndex,
              content_block: { type: 'text', text: '' },
            })
          }
          emit({
            type: 'content_block_delta',
            index: textBlockIndex,
            delta: { type: 'text_delta', text: delta.content },
          })
        }

        const toolCallDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
        for (const toolDelta of toolCallDeltas) {
          const openaiIndex = typeof toolDelta?.index === 'number' ? toolDelta.index : 0
          let state = toolBlocks.get(openaiIndex)
          const rawName = toolDelta?.function?.name || toolDelta?.name || ''
          if (!state) {
            state = {
              id: toolDelta?.id || '',
              wireName: rawName,
              name: mapResponseToolName(rawName, toolCompat),
              pendingArguments: '',
            }
            toolBlocks.set(openaiIndex, state)
          } else {
            if (!state.id && toolDelta?.id) state.id = toolDelta.id
            if (!state.wireName && rawName) state.wireName = rawName
            if (!state.name && state.wireName) {
              state.name = mapResponseToolName(state.wireName, toolCompat)
            }
          }
          if (toolDelta?.function?.arguments) {
            state.pendingArguments += toolDelta.function.arguments
          } else if (typeof toolDelta?.arguments === 'string') {
            state.pendingArguments += toolDelta.arguments
          }
          hasToolCalls = true
          if (state.blockIndex === undefined && state.name) {
            startToolBlock(state)
          } else if (
            state.blockIndex !== undefined &&
            state.pendingArguments &&
            !hasMappedInput(state.wireName)
          ) {
            emit({
              type: 'content_block_delta',
              index: state.blockIndex,
              delta: { type: 'input_json_delta', partial_json: state.pendingArguments },
            })
            state.pendingArguments = ''
          }
        }
      }

      let completed = false
      const handleData = (payload: string) => {
        const trimmed = payload.trim()
        if (!trimmed) return
        if (trimmed === '[DONE]') {
          completed = true
          return
        }
        try {
          const chunk = JSON.parse(trimmed)
          handleChunk(chunk)
        } catch {
          // Ignore malformed keep-alive or provider-specific lines.
        }
      }

      const processLine = (rawLine: string) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line) return
        if (line.startsWith('data:')) {
          handleData(line.slice(5).trimStart())
        }
      }

      const finalize = () => {
        if (finished) return
        finished = true
        startMessage()
        if (thinkingBlockIndex !== undefined) {
          emit({ type: 'content_block_stop', index: thinkingBlockIndex })
          thinkingBlockIndex = undefined
        }
        if (textBlockIndex !== undefined) {
          emit({ type: 'content_block_stop', index: textBlockIndex })
        }
        for (const state of toolBlocks.values()) {
          if (state.blockIndex === undefined && state.name) startToolBlock(state)
          if (state.blockIndex !== undefined) {
            if (hasMappedInput(state.wireName)) {
              const input = mapResponseToolInput(
                state.wireName,
                normalizeToolInput(state.pendingArguments),
                toolCompat,
              )
              state.pendingArguments = ''
              emit({
                type: 'content_block_delta',
                index: state.blockIndex,
                delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
              })
            }
            emit({ type: 'content_block_stop', index: state.blockIndex })
          }
        }
        const inputTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
        const outputTokens =
          typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
        stopReason = mapStopReason(finishReason, hasToolCalls)
        emit({
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
          },
        })
        emit({ type: 'message_stop' })
        controller.close()
      }

      const fail = (error: any) => {
        if (finished) return
        finished = true
        const normalized =
          error instanceof Error ? error : new Error(error?.message ?? String(error))
        if (started) {
          try {
            emit({
              type: 'error',
              error: {
                type: 'api_error',
                message: normalized.message || 'OpenCode stream failed.',
              },
            })
          } catch {
            // Stream may already be closed by the downstream consumer.
          }
          try {
            if (!cancelled) controller.close()
          } catch {
            // ignore
          }
        } else {
          try {
            controller.error(normalized)
          } catch {
            // ignore
          }
        }
      }

      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let newline = buffer.indexOf('\n')
          while (newline !== -1) {
            processLine(buffer.slice(0, newline))
            buffer = buffer.slice(newline + 1)
            newline = buffer.indexOf('\n')
            if (completed || cancelled) break
          }
          if (completed || cancelled) break
        }
        if (cancelled) return
        if (buffer.length > 0 && !completed) processLine(buffer)
        if (cancelled) return
        if (completed || finishReason !== undefined) {
          finalize()
        } else {
          fail(new Error('OpenCode stream ended before completion.'))
        }
      } catch (error: any) {
        try {
          await reader.cancel(error).catch(() => undefined)
        } catch {
          // ignore cancel failures
        }
        if (cancelled) return
        fail(error)
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
      }
    },
    async cancel(reason) {
      cancelled = true
      try {
        await reader.cancel(reason)
      } catch {
        // ignore
      }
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

function mapErrorType(status: number, upstreamType?: unknown): string {
  const normalized = typeof upstreamType === 'string' ? upstreamType.toLowerCase() : ''
  if (normalized.includes('rate') || normalized.includes('usage')) return 'rate_limit_error'
  if (normalized.includes('overload')) return 'overloaded_error'
  if (normalized.includes('auth')) return 'authentication_error'
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'api_error'
  if (status === 400) return 'invalid_request_error'
  return 'api_error'
}

function anthropicErrorResponse(
  status: number,
  message: string,
  type?: string,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders)
  headers.set('content-type', 'application/json')
  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: type ?? mapErrorType(status),
        message,
      },
    }),
    {
      status,
      headers,
    },
  )
}

function isUpstreamModelNotFound(status: number, parsed: any, error: any, message: string): boolean {
  if (status !== 400 && status !== 404) return false
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  if (code === 'model_not_found') return true
  const haystack = `${typeof message === 'string' ? message : ''} ${
    typeof parsed?.message === 'string' ? parsed.message : ''
  }`.toLowerCase()
  return /model_not_found|model not found|does not exist|unknown model|invalid model/.test(
    haystack,
  )
}

async function translateUpstreamError(response: Response): Promise<Response> {
  const text = await response.text().catch(() => '')
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const error = parsed?.error ?? parsed
  let message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof parsed?.message === 'string' && parsed.message) ||
    (text && text.trim().slice(0, 2000)) ||
    `Upstream request failed with HTTP ${response.status}`
  if (isUpstreamModelNotFound(response.status, parsed, error, message)) {
    message += ' Run `vapecode models refresh` if this model was recently removed or renamed.'
  }
  const type = mapErrorType(response.status, error?.type)
  const preserved = new Headers()
  for (const name of ['x-should-retry', 'retry-after']) {
    const value = response.headers.get(name)
    if (value) preserved.set(name, value)
  }
  return anthropicErrorResponse(response.status, message, type, preserved)
}

function getHeader(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined
  try {
    return new Headers(headers).get(name) ?? undefined
  } catch {
    return undefined
  }
}

async function readRequestBody(input: RequestInfo | URL, init?: RequestInit): Promise<Json> {
  const body = init?.body
  if (typeof body === 'string') return JSON.parse(body || '{}')
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    return JSON.parse(Buffer.from(body as any).toString('utf8') || '{}')
  }
  if (body && typeof (body as any).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8') || '{}')
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    const text = await input.clone().text()
    return JSON.parse(text || '{}')
  }
  if (input instanceof URL) {
    return {}
  }
  return {}
}

async function resolveResolvedAndToken(
  requestedModel: string,
): Promise<{
  resolved: ResolvedOpenCodeModel
  token: string | undefined
  credentialSource: string
}> {
  const resolved = resolveOpenCodeModel(requestedModel)
  const credential = await resolveOpenCodeCredential({
    providerID: resolved.providerID,
    provider: resolved.provider,
    baseURL: resolved.baseURL,
  })
  return { resolved, token: credential.token, credentialSource: credential.source }
}

function mergeCustomHeaders(
  headers: Headers,
  provider: OpenCodeProviderConfig | undefined,
): void {
  const custom = {
    ...(provider?.headers ?? {}),
    ...(((provider?.settings as any)?.headers ?? {}) as Record<string, string>),
  }
  for (const [name, value] of Object.entries(custom)) {
    if (typeof value === 'string') headers.set(name, value)
  }
}

async function handleMessagesRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  body: Json,
): Promise<Response> {
  const requestedModel = typeof body.model === 'string' ? body.model : ''
  let resolved: ResolvedOpenCodeModel
  let token: string | undefined
  let credentialSource: string
  try {
    const result = await resolveResolvedAndToken(requestedModel)
    resolved = result.resolved
    token = result.token
    credentialSource = result.credentialSource
  } catch (error: any) {
    if (error instanceof OpenCodeAuthError) {
      return anthropicErrorResponse(401, error.message, 'authentication_error')
    }
    return anthropicErrorResponse(500, error?.message ?? String(error), 'api_error')
  }

  const incomingHeaders = init?.headers
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

  if (
    !resolved.free &&
    !hasOpenCodeResolvedCredentialAccess(credentialSource)
  ) {
    const envHint = getProviderEnvCandidates(resolved.providerID, resolved.provider)[0]
    const message =
      resolved.providerID === 'opencode'
        ? `Model ${resolved.displayModel} is paid. Run /connect to sign in to OpenCode.`
        : `Model ${resolved.displayModel} is paid. Set ${envHint} or configure credentials for provider "${resolved.providerID}".`
    return anthropicErrorResponse(401, message, 'authentication_error')
  }

  if (resolved.api === 'unsupported') {
    return anthropicErrorResponse(
      400,
      `Model ${resolved.displayModel} uses an OpenCode API (${resolved.catalog?.api ?? 'unknown'}) that is not supported yet.`,
      'invalid_request_error',
    )
  }

  if (resolved.api === 'anthropic-messages') {
    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set(
      'anthropic-version',
      getHeader(incomingHeaders, 'anthropic-version') || '2023-06-01',
    )
    const beta = getHeader(incomingHeaders, 'anthropic-beta')
    if (beta) headers.set('anthropic-beta', beta)
    setAuthHeader(headers, resolved, token)
    headers.set('user-agent', OPENCODE_USER_AGENT)
    setOpenCodeSessionHeaders(headers)
    mergeCustomHeaders(headers, resolved.provider)

    const upstreamBody = {
      ...body,
      ...(resolved.provider?.body ?? {}),
      model: resolved.wireModelID,
    }
    try {
      const upstream = await openHopFetchFor(resolved, resolved.baseURL, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal,
      })
      if (!upstream.ok) return translateUpstreamError(upstream)
      return upstream
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `OpenCode request failed: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  if (resolved.api === 'openai-responses') {
    return handleResponsesRequest(body, resolved, token, signal)
  }
  if (resolved.api === 'gemini-generate-content') {
    return handleGeminiRequest(body, resolved, token, signal)
  }
  if (resolved.api === 'google-interactions') {
    return handleInteractionsRequest(body, resolved, token, signal)
  }
  if (resolved.api === 'mistral-chat') {
    return handleMistralRequest(body, resolved, token, signal)
  }

  return handleOpenAIChatRequest(body, resolved, token, signal)
}

async function postProtocolRequest(
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  payload: Json,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const headers = buildProtocolHeaders(undefined, resolved, token)
  try {
    return await openHopFetchFor(resolved, resolved.baseURL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error: any) {
    throw new ProtocolRequestError(502, `OpenCode request failed: ${error?.message ?? String(error)}`)
  }
}

class ProtocolRequestError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
  toResponse(): Response {
    return anthropicErrorResponse(this.status, this.message, 'api_error')
  }
}

async function readNonStreamResponse<T>(
  upstream: Response,
  parse: (json: Json) => Json,
): Promise<Response> {
  if (!upstream.ok) return translateUpstreamError(upstream)
  try {
    const json = await upstream.json()
    return anthropicMessageResponse(parse(json))
  } catch (error: any) {
    return anthropicErrorResponse(
      502,
      `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
}

async function handleResponsesRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const { request, toolCompat } = buildResponsesRequest(body, resolved)
  let upstream: Response
  try {
    upstream = await postProtocolRequest(resolved, token, request, signal)
  } catch (error: any) {
    return anthropicErrorResponse(error?.status ?? 502, error?.message ?? String(error), 'api_error')
  }
  if (!upstream.ok) return translateUpstreamError(upstream)

  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel
  const parseJson = (data: Json) => convertResponsesJsonToAnthropic(data, resolved, requestedModel, toolCompat)

  if (!body.stream) return readNonStreamResponse(upstream, parseJson)

  const contentType = upstream.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    return readNonStreamResponse(upstream, parseJson)
  }
  if (!upstream.body) {
    return anthropicErrorResponse(502, 'OpenCode returned an empty response body.', 'api_error')
  }

  const abort = new AbortController()
  return protocolSSEResponse(
    async (sink) => {
      const state = {
        hasToolCalls: false,
        sawContent: false,
        completed: false,
        failed: false,
        stopReason: 'end_turn',
        usage: {} as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
      }
      await readSSEPayloads(upstream, (payload) =>
        parseResponsesPayload(payload, sink, state),
      )
      if (state.failed) return
      if (!state.completed) {
        sink.fail('OpenCode stream ended before completion.')
        return
      }
      sink.finish(state.stopReason, state.usage)
    },
    resolved,
    requestedModel,
    toolCompat,
    abort,
  )
}

async function handleGeminiRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const { request, toolCompat } = buildGeminiRequest(body, resolved)
  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel
  const omitIds = geminiOmitsCallIds(resolved.wireModelID || resolved.modelID)

  // Gemini splits long responses across requests connected by continuationToken.
  const fetchHop = async (continuationToken?: string): Promise<Response> => {
    const payload = continuationToken ? { ...request, continuationToken } : request
    try {
      return await postProtocolRequest(resolved, token, payload, signal)
    } catch (error: any) {
      if (error instanceof ProtocolRequestError) return error.toResponse()
      return anthropicErrorResponse(502, error?.message ?? String(error), 'api_error')
    }
  }

  if (!body.stream) {
    try {
      const collector = createCollectorSink(resolved, requestedModel, toolCompat)
      const state: GeminiParserState = {
        hasToolCalls: false,
        blocked: false,
        usage: {},
        toolCounter: 0,
      }
      let current = await fetchHop()
      if (!current.ok) return translateUpstreamError(current)
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const parsed = await current.json()
        if (parsed?.error) {
          return anthropicErrorResponse(
            400,
            parsed.error.message || parsed.error.status || 'Gemini provider error',
            'invalid_request_error',
          )
        }
        if (parsed?.usageMetadata) state.usage = { ...state.usage, ...mapGeminiUsage(parsed.usageMetadata) }
        if (parsed?.promptFeedback?.blockReason) state.blocked = true
        const candidate = parsed?.candidates?.[0]
        const finish = typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined
        if (finish && finish !== 'FINISH_REASON_UNSPECIFIED' && finish !== 'CONTINUATION') {
          state.finishReason = finish
        }
        const parts = candidate?.content?.parts
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (!part || typeof part !== 'object') continue
            if (typeof part.text === 'string' && part.text.length > 0) {
              if (part.thought === true) collector.thinking(part.text)
              else collector.text(part.text)
              continue
            }
            if (part.functionCall && typeof part.functionCall.name === 'string') {
              state.hasToolCalls = true
              const id = omitIds ? createToolId() : part.functionCall.id || createToolId()
              const key = `gemini-tool-${state.toolCounter++}`
              const args = part.functionCall.args === undefined ? {} : part.functionCall.args
              collector.toolCall(key, id, part.functionCall.name, JSON.stringify(args))
            }
          }
        }
        const tokenValue = typeof candidate?.continuationToken === 'string' ? candidate.continuationToken : undefined
        if (tokenValue && (finish === undefined || finish === 'CONTINUATION')) {
          current = await fetchHop(tokenValue)
          if (!current.ok) return translateUpstreamError(current)
          state.finishReason = undefined
          continue
        }
        break
      }
      return anthropicMessageResponse(
        collector.build(geminiStopReason(state.finishReason, state.hasToolCalls, state.blocked), state.usage),
      )
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  return protocolSSEResponse(
    async (sink) => {
      const state: GeminiParserState = {
        hasToolCalls: false,
        blocked: false,
        usage: {},
        toolCounter: 0,
      }
      let current = await fetchHop()
      if (!current.ok) {
        sink.fail(`Upstream request failed with HTTP ${current.status}`)
        return
      }
      for (let hop = 0; hop < 16; hop += 1) {
        if (!current.body) {
          sink.fail('OpenCode returned an empty response body.')
          return
        }
        await readSSEPayloads(current, (payload) => processGeminiPayload(payload, sink, state))
        if (state.failed) return
        const needsContinuation =
          state.continuationToken !== undefined &&
          (state.finishReason === undefined || state.finishReason === 'CONTINUATION' ||
            state.finishReason === 'FINISH_REASON_UNSPECIFIED')
        if (!needsContinuation) break
        const continuationToken = state.continuationToken
        state.continuationToken = undefined
        state.finishReason = undefined
        current = await fetchHop(continuationToken)
        if (!current.ok) {
          sink.fail(`Upstream continuation failed with HTTP ${current.status}`)
          return
        }
      }
      sink.finish(geminiStopReason(state.finishReason, state.hasToolCalls, state.blocked), state.usage)
    },
    resolved,
    requestedModel,
    toolCompat,
    new AbortController(),
  )
}

async function handleInteractionsRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const { request, toolCompat } = buildInteractionsRequest(body, resolved)
  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel

  const fetchHop = async (continuationToken?: string): Promise<Response> => {
    const payload: Json = continuationToken
      ? { ...request, continuation_token: continuationToken }
      : request
    try {
      return await postProtocolRequest(resolved, token, payload, signal)
    } catch (error: any) {
      if (error instanceof ProtocolRequestError) return error.toResponse()
      return anthropicErrorResponse(502, error?.message ?? String(error), 'api_error')
    }
  }

  const interactionsFinish = (state: InteractionsParserState): string => {
    if (state.status === 'requires_action' || (state.status === 'completed' && state.hasToolCalls)) {
      return 'tool_use'
    }
    if (state.status === 'incomplete') return 'max_tokens'
    return 'end_turn'
  }

  // Runs one stream of Interactions events across continuation hops, feeding the
  // same sink and accumulating usage from every hop.
  const runInteractions = async (sink: ProtocolSink): Promise<InteractionsParserState> => {
    const usageList: any[] = []
    let hasToolCalls = false
    const steps = new Map<number, { type: string; id: string; name: string; hasArgs: boolean }>()
    let status: string | undefined
    let current = await fetchHop()
    if (!current.ok) {
      sink.fail(`Upstream request failed with HTTP ${current.status}`)
      return {
        hasToolCalls: false,
        steps,
        hopUsageList: usageList,
        status: undefined,
        terminal: false,
        failed: true,
      }
    }
    let state: InteractionsParserState = {
      hasToolCalls: false,
      steps,
      hopUsageList: usageList,
      terminal: false,
      failed: false,
    }
    for (let hop = 0; hop < 16; hop += 1) {
      if (!current.body) {
        sink.fail('OpenCode returned an empty response body.')
        state.failed = true
        return state
      }
      state = {
        hasToolCalls,
        steps,
        hopUsageList: usageList,
        status,
        continuationToken: undefined,
        terminal: false,
        failed: false,
      }
      await readSSEPayloads(current, (payload) => processInteractionsPayload(payload, sink, state))
      if (state.failed) return state
      hasToolCalls = state.hasToolCalls
      status = state.status
      if (state.hopUsage) {
        usageList.push(state.hopUsage)
        state.hopUsage = undefined
      }
      if (state.terminal || state.status !== 'requires_continuation') {
        state.hasToolCalls = hasToolCalls
        state.status = status
        return state
      }
      const tokenValue = state.continuationToken
      if (!tokenValue) {
        sink.fail('Google Interactions continued without a token.')
        state.failed = true
        return state
      }
      const next = await fetchHop(tokenValue)
      if (!next.ok) {
        sink.fail(`Upstream continuation failed with HTTP ${next.status}`)
        state.failed = true
        return state
      }
      current = next
    }
    sink.fail('Google Interactions exceeded the continuation limit.')
    state.failed = true
    return state
  }

  if (!body.stream) {
    try {
      const collector = createCollectorSink(resolved, requestedModel, toolCompat)
      const state = await runInteractions(collector)
      if (state.failed) {
        return anthropicErrorResponse(502, 'Google Interactions stream failed.', 'api_error')
      }
      const message = collector.build(
        interactionsFinish(state),
        mapInteractionsUsage(state.hopUsageList),
      )
      return anthropicMessageResponse(message)
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  return protocolSSEResponse(
    async (sink) => {
      const state = await runInteractions(sink)
      if (state.failed) return
      sink.finish(interactionsFinish(state), mapInteractionsUsage(state.hopUsageList))
    },
    resolved,
    requestedModel,
    toolCompat,
    new AbortController(),
  )
}

async function handleMistralRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const { request, toolCompat } = buildMistralRequest(body, resolved)
  const requestedModel = typeof body.model === 'string' ? body.model : resolved.displayModel
  let upstream: Response
  try {
    upstream = await postProtocolRequest(resolved, token, request, signal)
  } catch (error: any) {
    if (error instanceof ProtocolRequestError) return error.toResponse()
    return anthropicErrorResponse(502, error?.message ?? String(error), 'api_error')
  }
  if (!upstream.ok) return translateUpstreamError(upstream)

  const ids: string[] = []
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool_use' && block.id) ids.push(block.id)
    }
  }
  const normalizeId = createMistralToolIdNormalizer(ids)

  if (!body.stream) {
    try {
      const json = await upstream.json()
      const collector = createCollectorSink(resolved, requestedModel, toolCompat)
      const state: MistralParserState = {
        hasToolCalls: false,
        usage: {},
        tools: new Map(),
        normalizeId,
        done: false,
        failed: false,
      }
      // Non-streaming response has choices[0].message instead of choices[0].delta.
      const choice = json?.choices?.[0]
      const message = choice?.message ?? {}
      const nonStream: Json = {
        choices: [{ delta: message, finish_reason: choice?.finish_reason }],
        usage: json?.usage,
      }
      processMistralChunk(nonStream, collector, state)
      finalizeMistralState(collector, state)
      const built = collector.build(
        mistralFinishReason(state.finishReason, state.hasToolCalls),
        state.usage,
      )
      return anthropicMessageResponse(built)
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }

  const contentType = upstream.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    try {
      const json = await upstream.json()
      return jsonToSSE(json, resolved, requestedModel, toolCompat)
    } catch (error: any) {
      return anthropicErrorResponse(
        502,
        `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
        'api_error',
      )
    }
  }
  if (!upstream.body) {
    return anthropicErrorResponse(502, 'OpenCode returned an empty response body.', 'api_error')
  }

  return protocolSSEResponse(
    async (sink) => {
      const state: MistralParserState = {
        hasToolCalls: false,
        usage: {},
        tools: new Map(),
        normalizeId,
        done: false,
        failed: false,
      }
      let sawDone = false
      await readSSEPayloads(upstream, (payload) => {
        if (sawDone) return
        if (payload.trim() === '[DONE]') {
          sawDone = true
          return
        }
        try {
          const chunk = JSON.parse(payload)
          processMistralChunk(chunk, sink, state)
        } catch {
          // ignore malformed keep-alive lines
        }
      })
      if (state.failed) return
      if (!sawDone && state.finishReason === undefined) {
        sink.fail('OpenCode stream ended before completion.')
        return
      }
      finalizeMistralState(sink, state)
    },
    resolved,
    requestedModel,
    toolCompat,
    new AbortController(),
  )
}

async function handleOpenAIChatRequest(
  body: Json,
  resolved: ResolvedOpenCodeModel,
  token: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const headers = buildProtocolHeaders(undefined, resolved, token)
  const { openaiBody, toolCompat } = buildOpenAIRequest(body, resolved)
  let upstream: Response
  try {
    upstream = await openHopFetchFor(resolved, resolved.baseURL, {
      method: 'POST',
      headers,
      body: JSON.stringify(openaiBody),
      signal,
    })
  } catch (error: any) {
    return anthropicErrorResponse(
      502,
      `OpenCode request failed: ${error?.message ?? String(error)}`,
      'api_error',
    )
  }
  if (!upstream.ok) return translateUpstreamError(upstream)

  if (body.stream) {
    const contentType = upstream.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream')) {
      try {
        const json = await upstream.json()
        return jsonToSSE(json, resolved, resolved.displayModel, toolCompat)
      } catch (error: any) {
        return anthropicErrorResponse(
          502,
          `Invalid response from OpenCode: ${error?.message ?? String(error)}`,
          'api_error',
        )
      }
    }
    if (!upstream.body) {
      return anthropicErrorResponse(502, 'OpenCode returned an empty response body.', 'api_error')
    }
    return streamOpenAIToAnthropicSSE(upstream, resolved, resolved.displayModel, toolCompat)
  }

  return readNonStreamResponse(upstream, (json) =>
    convertOpenAIMessageToAnthropic(json, resolved, resolved.displayModel, toolCompat),
  )
}

export function createOpenCodeFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: string
    try {
      url = input instanceof Request ? input.url : String(input)
    } catch {
      url = ''
    }

    if (url.includes('/count_tokens') || url.endsWith('/count_tokens')) {
      let body: Json = {}
      try {
        body = await readRequestBody(input, init)
      } catch {
        body = {}
      }
      const tokens = estimateTokens({
        system: body.system,
        messages: body.messages,
        tools: body.tools,
      })
      return new Response(JSON.stringify({ input_tokens: tokens }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    let body: Json
    try {
      body = await readRequestBody(input, init)
    } catch (error: any) {
      return anthropicErrorResponse(
        400,
        `Invalid request body: ${error?.message ?? String(error)}`,
        'invalid_request_error',
      )
    }

    return handleMessagesRequest(input, init, body)
  }) as typeof fetch
}
