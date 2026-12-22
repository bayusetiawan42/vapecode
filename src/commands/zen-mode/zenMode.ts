import type { ToolUseContext } from '../../tools/Tool.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { saveGlobalConfig } from '../../utils/settings/config.js'

export const call: LocalJSXCommandCall = async (
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & {
    getAppState: () => { zenMode: boolean }
    setAppState: (
      updater: (prev: { zenMode: boolean }) => { zenMode: boolean },
    ) => void
  },
  args: string,
) => {
  const arg = (args ?? '').trim().toLowerCase()
  if (arg && arg !== 'on' && arg !== 'off' && arg !== 'toggle') {
    onDone('Usage: /zen-mode [on|off]', { display: 'system' })
    return null
  }

  const currentlyOn = context.getAppState().zenMode
  const wantOn = arg === 'on' ? true : arg === 'off' ? false : !currentlyOn

  context.setAppState(prev => ({
    ...prev,
    zenMode: wantOn,
  }))
  saveGlobalConfig(current => ({
    ...current,
    zenMode: wantOn,
  }))

  onDone(
    wantOn
      ? 'Zen mode on — tool calls are grouped into summaries. Use /zen-mode off or toggle it in /config to show them normally.'
      : 'Zen mode off — tool calls are shown normally (not verbose). Use /zen-mode on or toggle it in /config to restore grouping.',
    { display: 'system' },
  )
  return null
}
