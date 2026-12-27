import * as React from 'react'
import { OpenHopPanel, call as openHopCall } from '../../components/openhop/OpenHopPanel.js'
import type { LocalJSXCommandCall } from '../../types/command.js'

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  return openHopCall(onDone, context, args)
}

export default OpenHopPanel
