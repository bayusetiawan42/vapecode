import { getSystemPrompt } from '../../constants/prompts.js'
import { registerAsyncAgent } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { runAgent } from '../../tools/AgentTool/runAgent.js'
import { runAsyncAgentLifecycle } from '../../tools/AgentTool/agentToolUtils.js'
import {
  FORK_AGENT,
  buildForkedMessages,
} from '../../tools/AgentTool/forkSubagent.js'
import type { LocalCommandCall } from '../../types/command.js'
import { asAgentId } from '../../types/ids.js'
import { runWithAgentContext } from '../../utils/task/agentContext.js'
import { logForDebugging } from '../../utils/telemetry/debug.js'
import { getLastAssistantMessage } from '../../utils/messages.js'
import { getAgentModel } from '../../utils/model/agent.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import { buildEffectiveSystemPrompt } from '../../utils/messages/systemPrompt.js'
import { createAgentId } from '../../utils/uuid.js'
import type { ToolUseContext } from '../../tools/Tool.js'

/**
 * `/subtask <directive>` — start a fork subagent in the background.
 *
 * Official behavior (2.1.212 split): `/fork` copies the session into a new
 * background session, while `/subtask` launches the in-session fork that
 * inherits the whole conversation so far (same system prompt, tools, model,
 * and message history as the parent) and runs while you keep working. The
 * fork's own tool calls stay out of the main conversation; only its final
 * result comes back as a completion notification.
 *
 * Implementation: mirrors the Agent tool's fork path — parent system-prompt
 * bytes (renderedSystemPrompt when available, else recomputed), exact tool
 * pool, forkContextMessages — but driven directly by the command instead of
 * an assistant tool call, so there is no last-assistant tool_use to clone:
 * buildForkedMessages falls back to a lone directive message when the seed
 * assistant message is undefined, and the full parent history is supplied
 * via forkContextMessages (runAgent prepends it, cache-identical).
 */
export const call: LocalCommandCall = async (args, context) => {
  const directive = args.trim()
  if (!directive) {
    return {
      type: 'text',
      value:
        'Usage: /subtask <directive> — fork the current conversation into a background subagent working on the directive.',
    }
  }

  const ctx = context as ToolUseContext
  const appState = ctx.getAppState()
  const rootSetAppState = ctx.setAppStateForTasks ?? ctx.setAppState

  // Parent system prompt bytes (cache-identical prefix for the fork).
  let forkParentSystemPrompt = ctx.renderedSystemPrompt
  if (!forkParentSystemPrompt) {
    const mainThreadAgentDefinition = appState.agent
      ? appState.agentDefinitions.activeAgents.find(
          a => a.agentType === appState.agent,
        )
      : undefined
    const additionalWorkingDirectories = Array.from(
      appState.toolPermissionContext.additionalWorkingDirectories.keys(),
    )
    const defaultSystemPrompt = await getSystemPrompt(
      ctx.options.tools,
      ctx.options.mainLoopModel,
      additionalWorkingDirectories,
      ctx.options.mcpClients,
    )
    forkParentSystemPrompt = buildEffectiveSystemPrompt({
      mainThreadAgentDefinition,
      toolUseContext: ctx,
      customSystemPrompt: ctx.options.customSystemPrompt,
      defaultSystemPrompt,
      appendSystemPrompt: ctx.options.appendSystemPrompt,
    })
  }

  // Seed assistant message for buildForkedMessages: the command path is not
  // a tool call, so use the last assistant message if one exists (its
  // tool_use blocks get identical placeholder results). Without one, the
  // helper falls back to a directive-only message and runAgent prepends
  // forkContextMessages (the full parent history).
  const lastAssistant = getLastAssistantMessage(ctx.messages)
  const promptMessages = buildForkedMessages(directive, lastAssistant)

  const description =
    directive.split(/\s+/).slice(0, 6).join(' ') || 'fork subtask'
  const agentId = createAgentId()
  const selectedAgent = FORK_AGENT
  const resolvedAgentModel = getAgentModel(
    selectedAgent.model,
    ctx.options.mainLoopModel,
    undefined,
    appState.toolPermissionContext.mode,
  )

  const agentBackgroundTask = registerAsyncAgent({
    agentId,
    description,
    prompt: directive,
    selectedAgent,
    setAppState: rootSetAppState,
    model: resolvedAgentModel,
  })

  const canUseTool = (context.canUseTool ?? hasPermissionsToUseTool) as Parameters<
    typeof runAgent
  >[0]['canUseTool']

  const asyncAgentContext = {
    agentId,
    agentType: 'subagent' as const,
    subagentName: selectedAgent.agentType,
    isBuiltIn: true,
    invocationKind: 'spawn' as const,
    invocationEmitted: false,
  }

  void runWithAgentContext(asyncAgentContext, () =>
    runAsyncAgentLifecycle({
      taskId: agentBackgroundTask.agentId,
      abortController: agentBackgroundTask.abortController!,
      makeStream: onCacheSafeParams =>
        runAgent({
          agentDefinition: selectedAgent,
          promptMessages,
          toolUseContext: ctx,
          canUseTool,
          isAsync: true,
          querySource: 'agent:builtin:fork',
          model: undefined,
          override: {
            systemPrompt: forkParentSystemPrompt,
            agentId: asAgentId(agentBackgroundTask.agentId),
            abortController: agentBackgroundTask.abortController!,
          },
          availableTools: ctx.options.tools,
          forkContextMessages: ctx.messages,
          useExactTools: true,
          description,
          onCacheSafeParams,
        }),
      metadata: {
        prompt: directive,
        resolvedAgentModel,
        isBuiltInAgent: true,
        startTime: Date.now(),
        agentType: selectedAgent.agentType,
        isAsync: true,
      },
      description,
      toolUseContext: ctx,
      rootSetAppState,
      agentIdForCleanup: agentId,
      enableSummarization: true,
      getWorktreeResult: async () => ({}),
    }),
  )

  logForDebugging(
    `[subtask] fork launched agentId=${agentId} directive=${directive.slice(0, 80)}`,
  )

  return {
    type: 'text',
    value: `Fork started in the background (${description}). Its result will arrive here as a completion notification — /tasks lists it meanwhile.`,
  }
}
