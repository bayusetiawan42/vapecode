import type { LocalCommandCall } from '../../types/command.js'
import { clearConversation } from './conversation.js'

export const call: LocalCommandCall = async (_, context) => {
  await clearConversation(context)
  // 'skip' (not an empty text result): processSlashCommand returns zero
  // messages for skip, so neither the "❯ /clear" echo nor a stdout entry is
  // appended to the fresh transcript. The command leaves no trace in the
  // new session; the old session's file keeps its pre-clear contents only.
  return { type: 'skip' }
}
