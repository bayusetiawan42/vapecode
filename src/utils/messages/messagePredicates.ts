import type { Message, UserMessage } from '../types/message.js'

// tool_result messages share type:'user' with human turns; the discriminant
// is the optional toolUseResult field. Four PRs (#23977, #24016, #24022,
// #24025) independently fixed miscounts from checking type==='user' alone.
export function isHumanTurn(m: Message): m is UserMessage {
  return m.type === 'user' && !m.isMeta && m.toolUseResult === undefined
}

/**
 * True once the conversation contains a human turn (see isHumanTurn).
 * Used to hide the welcome announcements after the user has started
 * talking. Accepts both raw and normalized messages (isHumanTurn only
 * reads type/isMeta/toolUseResult).
 */
export function hasHumanMessage(messages: readonly Message[]): boolean {
  return messages.some(isHumanTurn)
}
