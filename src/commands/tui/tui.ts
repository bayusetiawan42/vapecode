import type { LocalCommandCall } from '../../types/command.js'
import { updateSettingsForSource } from '../../utils/settings/settings.js'
import {
  getTuiOverrideReason,
  isFullscreenEnvEnabled,
} from '../../utils/ui/fullscreen.js'

function rendererLabel(fullscreen: boolean): string {
  return fullscreen
    ? 'fullscreen (flicker-free alt-screen, virtual scroll)'
    : 'classic (normal terminal scrollback)'
}

export const call: LocalCommandCall = async args => {
  const arg = (args ?? '').trim().toLowerCase()
  const currentlyFullscreen = isFullscreenEnvEnabled()

  if (arg === 'status') {
    const override = getTuiOverrideReason()
    return {
      type: 'text',
      value: `TUI renderer: ${rendererLabel(currentlyFullscreen)}${override ? ` — pinned by ${override}` : ''}`,
    }
  }

  let wantFullscreen: boolean
  if (!arg) {
    // No argument toggles the active renderer.
    wantFullscreen = !currentlyFullscreen
  } else if (arg === 'fullscreen' || arg === 'on') {
    wantFullscreen = true
  } else if (arg === 'classic' || arg === 'default' || arg === 'off') {
    wantFullscreen = false
  } else {
    return {
      type: 'text',
      value:
        'Usage: /tui [fullscreen|classic] — no argument toggles the renderer, /tui status prints the active one.',
    }
  }

  const { error } = updateSettingsForSource('userSettings', {
    tui: wantFullscreen ? 'fullscreen' : 'default',
  })
  if (error) {
    return {
      type: 'text',
      value: `Could not save the TUI renderer setting: ${error.message}`,
    }
  }

  const effectiveFullscreen = isFullscreenEnvEnabled()
  if (effectiveFullscreen !== wantFullscreen) {
    const override = getTuiOverrideReason()
    return {
      type: 'text',
      value: `Saved TUI renderer: ${wantFullscreen ? 'fullscreen' : 'classic'}, but this session stays ${rendererLabel(effectiveFullscreen)}${override ? ` because ${override} overrides it` : ''}.`,
    }
  }

  return {
    type: 'text',
    value: wantFullscreen
      ? 'TUI renderer: fullscreen (flicker-free alt-screen, virtual scroll). Run /tui classic to switch back.'
      : 'TUI renderer: classic (normal terminal scrollback). Run /tui fullscreen to switch.',
  }
}
