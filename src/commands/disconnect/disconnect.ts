import type { LocalCommandCall } from '../../types/command.js'
import {
  getOpenCodeConnectStatus,
  revokeOpenCodeConnectCredential,
} from '../../services/opencode/connect.js'

export const call: LocalCommandCall = async () => {
  const status = getOpenCodeConnectStatus()
  if (!status.connected) {
    return { type: 'text', value: 'OpenCode is not connected.' }
  }
  await revokeOpenCodeConnectCredential()
  return {
    type: 'text',
    value: 'Disconnected OpenCode. Free models remain available through the OpenHop gateway.',
  }
}
