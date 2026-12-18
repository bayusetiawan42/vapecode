import type { LocalCommandCall } from '../../types/command.js'
import {
  clearAllOpenCodeStoredCredentials,
  getOpenCodeConnectStatus,
  revokeOpenCodeConnectCredential,
} from '../../services/provider/connect.js'

export const call: LocalCommandCall = async () => {
  const status = getOpenCodeConnectStatus()
  let revokeError: string | undefined
  try {
    await revokeOpenCodeConnectCredential()
  } catch (error: any) {
    revokeError = error?.message ?? String(error)
  }

  const cleanup = await clearAllOpenCodeStoredCredentials()
  const failures: string[] = []
  if (revokeError) failures.push(`token revocation: ${revokeError}`)
  if (!cleanup.connectFile.removed) {
    failures.push(`vapecode-auth.json: ${cleanup.connectFile.error ?? 'not removed'}`)
  }
  if (cleanup.database.error) {
    failures.push(`opencode.db: ${cleanup.database.error}`)
  }
  if (cleanup.legacyAuthJson.error) {
    failures.push(`auth.json: ${cleanup.legacyAuthJson.error}`)
  }

  if (failures.length > 0) {
    return {
      type: 'text',
      value: `Disconnect incomplete: ${failures.join('; ')}. Run /disconnect again or remove the files manually.`,
    }
  }

  if (!status.connected && cleanup.database.removed === 0 && !cleanup.legacyAuthJson.removed) {
    return { type: 'text', value: 'OpenCode is not connected.' }
  }

  return {
    type: 'text',
    value: 'Disconnected OpenCode. Free models remain available through the OpenHop gateway.',
  }
}
