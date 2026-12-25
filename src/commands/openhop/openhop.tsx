import * as React from 'react'
import { OpenHopPanel } from '../../components/openhop/OpenHopPanel.js'
import type { LocalJSXCommandCall } from '../../types/command.js'

export const call: LocalJSXCommandCall = async (onDone, context) => {
  return <OpenHopPanel onDone={onDone} context={context} />
}

export default OpenHopPanel
