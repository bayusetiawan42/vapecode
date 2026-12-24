import { useAppState } from '../state/AppState.js'
import { getViewedAgentModelSetting } from '../state/selectors.js'
import {
  getDefaultMainLoopModelSetting,
  parseUserSpecifiedModel,
  type ModelName,
} from '../utils/model/model.js'

/**
 * Model the welcome header should name: the viewed subagent/teammate's
 * model when one is being viewed, otherwise the session (leader) model.
 * Upstream 2.1.314 (fullscreen) / 2.1.326 (non-fullscreen) — both header
 * render paths must follow the viewed agent, not the session.
 *
 * Subscribes to the viewed task + main-loop model inputs only, so the
 * header re-renders when the viewed agent (or its model) changes but not
 * on unrelated task churn.
 */
export function useViewedAgentModel(): ModelName {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const viewingAgentTaskId = useAppState(s => s.viewingAgentTaskId)
  const viewedTask = useAppState(s =>
    viewingAgentTaskId ? s.tasks[viewingAgentTaskId] : undefined,
  )

  const setting = getViewedAgentModelSetting({
    viewingAgentTaskId,
    tasks: viewedTask ? { [viewingAgentTaskId as string]: viewedTask } : {},
    mainLoopModel,
    mainLoopModelForSession,
  })
  return parseUserSpecifiedModel(setting ?? getDefaultMainLoopModelSetting())
}
