import { getInitialMainLoopModel } from '../../bootstrap/state.js'
import {
  OPENCODE_DEFAULT_PROVIDER,
  OPENHOP_PROVIDER_ID,
  formatOpenCodeSelection,
  getDefaultOpenCodeSelection,
  getProviderConnectionSync,
  hasOpenCodeConnectAccessSync,
  hasOpenCodeModelAccessSync,
  hasOpenCodePaidPlanAccess,
  isLocalOpenCodeUrl,
  loadOpenCodeConfig,
  resolveOpenCodeModel,
} from '../../services/provider/config.js'
import {
  getOpenCodeModels,
  getProviderCatalogModels,
  type OpenCodeCatalogModel,
} from '../../services/provider/catalogSync.js'
import {
  PREFERRED_PROVIDER_ORDER,
  catalogProviderIdFor,
  resolveProviderDefinition,
} from '../../services/provider/registry.js'
import {
  NINEROUTER_PROVIDER_ID,
  getNineRouterBaseURL,
  getNineRouterModelOwner,
  getNineRouterModels,
  getNineRouterState,
} from '../../services/provider/ninerouter.js'
import {
  FREEBUFF_PROVIDER_ID,
  getFreebuffCatalogModelsForOptions,
} from '../../services/freebuff/api.js'
import { getUserSpecifiedModelSetting, type ModelSetting } from './model.js'

export type ModelOption = {
  value: ModelSetting
  label: string
  description: string
  descriptionForModel?: string
  /** Non-selectable provider header row in the picker. */
  header?: boolean
}

export function getDefaultOptionForUser(): ModelOption {
  const selection = getDefaultOpenCodeSelection()
  const current = formatOpenCodeSelection(selection)
  const paidAccess = hasOpenCodePaidPlanAccess()
  return {
    value: null,
    label: paidAccess ? 'Default (recommended)' : 'Default (free models)',
    description: paidAccess
      ? `Use the selected default model (currently ${current})`
      : `Uses OpenHop free models without sign-in (currently ${current}). Run /connect to use OpenCode directly with your account (no OpenHop rotation), or bring your own API key for other providers.`,
    descriptionForModel: `Default model (currently ${current})`,
  }
}

function isZeroCostEntry(entry: any): boolean {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    typeof entry.input === 'number' &&
    typeof entry.output === 'number' &&
    entry.input === 0 &&
    entry.output === 0
  )
}

function isZeroCostConfiguredModel(modelConfig: any): boolean {
  const cost = modelConfig?.cost
  if (cost && typeof cost === 'object' && !Array.isArray(cost)) {
    if ('input' in cost || 'output' in cost) return isZeroCostEntry(cost)
  } else if (Array.isArray(cost) && cost.length > 0) {
    return cost.every(isZeroCostEntry)
  }
  return cost?.text?.input?.price === 0 && cost?.text?.output?.price === 0
}

function isLocalResolvedModel(model: string): boolean {
  try {
    return isLocalOpenCodeUrl(resolveOpenCodeModel(model).baseURL)
  } catch {
    return false
  }
}

function isResolvedModelAvailable(model: string): boolean {
  try {
    const resolved = resolveOpenCodeModel(model)
    const catalogStatus = (resolved.catalog as { status?: string } | undefined)?.status
    if (catalogStatus === 'deprecated') return false
    if (resolved.providerID === OPENHOP_PROVIDER_ID) {
      return resolved.free
    }
    if (resolved.providerID === OPENCODE_DEFAULT_PROVIDER) {
      const hasAccess = hasOpenCodeModelAccessSync({
        providerID: resolved.providerID,
        provider: resolved.provider,
        baseURL: resolved.baseURL,
      })
      return hasAccess && (resolved.free || hasOpenCodePaidPlanAccess())
    }
    return (
      resolved.free ||
      hasOpenCodeModelAccessSync({
        providerID: resolved.providerID,
        provider: resolved.provider,
        baseURL: resolved.baseURL,
      }) ||
      isLocalOpenCodeUrl(resolved.baseURL)
    )
  } catch {
    return false
  }
}

function describeCatalogModel(
  providerID: string,
  modelID: string,
  model: OpenCodeCatalogModel,
): ModelOption {
  const context = `${Math.round(model.context / 1000)}k context`
  const output = `${Math.round(model.output / 1000)}k output`
  // `free` means a genuinely free `-free` model (offered without /connect);
  // `zeroCost` just means both prices are 0 and is shown as `$0`.
  const priceLabel = model.free ? 'free' : model.zeroCost ? '$0' : null
  const ownerLabel =
    providerID === NINEROUTER_PROVIDER_ID ? getNineRouterModelOwner(modelID) ?? null : null
  const traits = [
    ownerLabel,
    priceLabel,
    model.reasoning ? 'reasoning' : null,
    model.vision ? 'vision' : null,
    model.tools ? 'tools' : null,
  ].filter(Boolean)
  const suffix = model.free ? ' (free)' : model.zeroCost ? ' ($0)' : ''
  return {
    value: `${providerID}/${modelID}`,
    label: `${modelID}${suffix}`,
    description: `${context} · ${output}${traits.length ? ` · ${traits.join(' · ')}` : ''}`,
    descriptionForModel: `${modelID} - ${context}, ${output}${priceLabel ? `, ${priceLabel}` : ''}`,
  }
}

function providerDisplayName(providerID: string): string {
  return resolveProviderDefinition(providerID).name || providerID
}

function providerHeader(providerID: string): ModelOption {
  return {
    value: `__provider__:${providerID}`,
    label: providerDisplayName(providerID),
    description: '',
    header: true,
  }
}

function addProviderModelOptions(
  options: ModelOption[],
  providerID: string,
  catalogModels: Record<string, OpenCodeCatalogModel>,
  configuredModels: Record<string, any> | undefined,
): void {
  // One credential check per provider, never per model: the sync checks read
  // the OpenCode DB and auth files, so scanning the whole catalog would freeze
  // the picker.
  const isOpenHopProvider = providerID === OPENHOP_PROVIDER_ID
  const isOpenCodeProvider = providerID === OPENCODE_DEFAULT_PROVIDER
  const isNineRouter = providerID === NINEROUTER_PROVIDER_ID
  const providerConfig = loadOpenCodeConfig().providers[providerID]
  const hasOpenCodeAccount = isOpenCodeProvider
    ? hasOpenCodeModelAccessSync({
        providerID,
        provider: providerConfig,
      })
    : false
  // 9Router exposes `/v1/models` without a key; a local base URL counts as a
  // credential for generic providers, but when the auth probe says a key is
  // required the provider stays unconnected (dimmed in /model) until it is set.
  const nineRouterAuthError = isNineRouter && getNineRouterState().status === 'auth-error'
  const paidAccess = isOpenHopProvider
    ? false
    : isOpenCodeProvider
      ? hasOpenCodeAccount && hasOpenCodePaidPlanAccess()
      : !nineRouterAuthError &&
        hasOpenCodeModelAccessSync({
          providerID,
          provider: providerConfig,
          baseURL: isNineRouter ? getNineRouterBaseURL(providerConfig) : undefined,
        })
  // Provider gating:
  // - `openhop`: always shows ONLY `*-free` models (anonymous, no /connect).
  // - `opencode`: requires /connect (or explicit credential); shows `*-free`
  //   models on free plan, plus `$0` and paid models on a paid plan.
  // - `freebuff`: always open — auto-login creates the token on first use.
  // - other providers: require a credential or local / zero-cost configured model.
  const isFreebuff = providerID === FREEBUFF_PROVIDER_ID
  if (isOpenCodeProvider && !hasOpenCodeAccount) return
  if (!isOpenHopProvider && !isOpenCodeProvider && !isFreebuff && !paidAccess) {
    const hasLocalConfigured = Object.keys(configuredModels ?? {}).some(modelID =>
      isLocalResolvedModel(`${providerID}/${modelID}`),
    )
    const hasZeroCostConfigured = Object.values(configuredModels ?? {}).some(modelConfig =>
      isZeroCostConfiguredModel(modelConfig),
    )
    if (!hasLocalConfigured && !hasZeroCostConfigured) return
  }
  const free: ModelOption[] = []
  const paid: ModelOption[] = []
  const seen = new Set<string>()
  for (const model of Object.values(catalogModels)) {
    const status = (model as { status?: string }).status
    if (status === 'deprecated') continue
    const value = `${providerID}/${model.id}`
    if (seen.has(value)) continue
    seen.add(value)
    if (model.free) {
      free.push(describeCatalogModel(providerID, model.id, model))
    } else if (!isOpenHopProvider && paidAccess) {
      paid.push(describeCatalogModel(providerID, model.id, model))
    }
  }
  if (!isOpenHopProvider) {
    for (const modelID of Object.keys(configuredModels ?? {})) {
      const value = `${providerID}/${modelID}`
      if (seen.has(value)) continue
      seen.add(value)
      const available =
        paidAccess ||
        isLocalResolvedModel(value) ||
        (!isOpenCodeProvider && isZeroCostConfiguredModel(configuredModels?.[modelID]))
      if (!available) {
        continue
      }
      paid.push({
        value,
        label: modelID,
        description: `${providerDisplayName(providerID)} · configured provider`,
      })
    }
  }
  free.sort((a, b) => String(a.value).localeCompare(String(b.value)))
  paid.sort((a, b) => String(a.value).localeCompare(String(b.value)))
  const providerOptions = [...free, ...paid]
  if (providerOptions.length === 0) return
  options.push(providerHeader(providerID), ...providerOptions)
}

function orderedProviderIDs(): string[] {
  const config = loadOpenCodeConfig()
  const result: string[] = []
  const push = (id: string) => {
    if (!result.includes(id)) result.push(id)
  }
  // Popular providers only (catalog has hundreds); configured providers are
  // always shown, plus any provider explicitly listed in opencode.json.
  for (const id of PREFERRED_PROVIDER_ORDER) {
    if (id === OPENHOP_PROVIDER_ID || id === OPENCODE_DEFAULT_PROVIDER) continue
    if (
      id === NINEROUTER_PROVIDER_ID ||
      id === FREEBUFF_PROVIDER_ID ||
      config.providers[id] ||
      Object.keys(getProviderCatalogModels(id)).length > 0
    ) {
      push(id)
    }
  }
  for (const id of Object.keys(config.providers)) {
    if (id === OPENHOP_PROVIDER_ID || id === OPENCODE_DEFAULT_PROVIDER) continue
    push(id)
  }
  return result
}

function getOpenHopModelOptions(): ModelOption[] {
  const options: ModelOption[] = []
  addProviderModelOptions(options, OPENHOP_PROVIDER_ID, getOpenCodeModels(), undefined)
  return options
}

function getOpenCodeModelOptions(): ModelOption[] {
  const options: ModelOption[] = []
  const config = loadOpenCodeConfig()
  addProviderModelOptions(
    options,
    OPENCODE_DEFAULT_PROVIDER,
    getOpenCodeModels(),
    config.providers[OPENCODE_DEFAULT_PROVIDER]?.models,
  )
  return options
}

function catalogModelsForProvider(providerID: string): Record<string, OpenCodeCatalogModel> {
  if (providerID === OPENHOP_PROVIDER_ID || providerID === OPENCODE_DEFAULT_PROVIDER) {
    return getOpenCodeModels()
  }
  if (providerID === FREEBUFF_PROVIDER_ID) {
    return getFreebuffCatalogModelsForOptions()
  }
  const base =
    getProviderCatalogModels(providerID) ??
    getProviderCatalogModels(catalogProviderIdFor(providerID)) ??
    {}
  if (providerID === NINEROUTER_PROVIDER_ID) {
    return { ...base, ...getNineRouterModels() }
  }
  return base
}

function getConfiguredProviderModelOptions(): ModelOption[] {
  const config = loadOpenCodeConfig()
  const options: ModelOption[] = []
  for (const providerID of orderedProviderIDs()) {
    if (providerID === OPENCODE_DEFAULT_PROVIDER) continue
    const catalogModels = catalogModelsForProvider(providerID)
    addProviderModelOptions(
      options,
      providerID,
      catalogModels,
      config.providers[providerID]?.models,
    )
  }
  return options
}

export type ModelProviderOption = {
  providerID: string
  name: string
  /** True when the provider's models can be opened (connected, local, or the OpenCode free lane). */
  connected: boolean
  statusLabel: string
  selectableModelCount: number
  /** When false, Enter does not hand off to /connect (e.g. local services). */
  connectable?: boolean
  /** Description hint shown when the provider row cannot be opened yet. */
  unavailableHint?: string
}

/**
 * Provider rows for the two-step `/model` picker. Every registered provider
 * gets a row: connected providers (and OpenCode's free lane) first in
 * preferred order, the rest after them for the connect shortcut. The count
 * is the number of models `addProviderModelOptions` would emit for that
 * provider, so a row shown as connected always opens a non-empty list.
 */
export function getModelProviderOptions(): ModelProviderOption[] {
  const config = loadOpenCodeConfig()
  const providerIDs = [OPENHOP_PROVIDER_ID, OPENCODE_DEFAULT_PROVIDER, ...orderedProviderIDs()]
  const rows: ModelProviderOption[] = []
  for (const providerID of providerIDs) {
    const isOpenHopProvider = providerID === OPENHOP_PROVIDER_ID
    const isOpenCodeProvider = providerID === OPENCODE_DEFAULT_PROVIDER
    const isNineRouter = providerID === NINEROUTER_PROVIDER_ID
    const catalogModels = catalogModelsForProvider(providerID)
    const probe: ModelOption[] = []
    addProviderModelOptions(
      probe,
      providerID,
      catalogModels,
      isOpenHopProvider ? undefined : config.providers[providerID]?.models,
    )
    const selectableModelCount = probe.filter(option => !option.header).length
    if (isOpenHopProvider) {
      rows.push({
        providerID,
        name: providerDisplayName(providerID),
        connected: selectableModelCount > 0,
        statusLabel: 'Free',
        selectableModelCount,
        connectable: false,
        unavailableHint: 'No free models available',
      })
      continue
    }
    if (isNineRouter) {
      const state = getNineRouterState()
      const running = state.status === 'running'
      const connected = running && selectableModelCount > 0
      let statusLabel: string
      let unavailableHint: string | undefined
      if (connected) {
        statusLabel = 'Running'
      } else if (running) {
        statusLabel = 'Running'
        unavailableHint = 'Running · No models returned by 9router'
      } else if (state.status === 'checking') {
        statusLabel = 'Checking'
        unavailableHint = 'Checking 9router…'
      } else if (state.status === 'auth-error') {
        statusLabel = 'Auth required'
        unavailableHint =
          state.error ?? 'Auth required · Run /connect 9router or set NINEROUTER_API_KEY'
      } else if (state.status === 'error') {
        statusLabel = 'Error'
        unavailableHint = state.error ? `${state.error} · Enter to retry` : 'Error · Enter to retry'
      } else {
        statusLabel = 'Not running'
        unavailableHint = 'Not running · Start 9router (Enter to retry)'
      }
      rows.push({
        providerID,
        name: providerDisplayName(providerID),
        connected,
        statusLabel,
        selectableModelCount,
        connectable: state.status === 'auth-error',
        unavailableHint,
      })
      continue
    }
    const connection = getProviderConnectionSync(providerID)
    // Freebuff is always available through auto-login, so its row opens
    // even before the first browser sign-in writes a token.
    const isFreebuff = providerID === FREEBUFF_PROVIDER_ID
    const connected =
      isFreebuff || connection.connected || (!isOpenCodeProvider && selectableModelCount > 0)
    let statusLabel: string
    if (isFreebuff) {
      statusLabel = connected ? 'Connected' : 'Not connected'
    } else if (isOpenCodeProvider) {
      statusLabel = connected
        ? hasOpenCodePaidPlanAccess()
          ? 'Connected'
          : 'Connected (Free)'
        : 'Not connected'
    } else if (!connected) {
      statusLabel = 'Not connected'
    } else if (connection.local) {
      statusLabel = 'Local'
    } else if (connection.connected) {
      statusLabel = 'Connected'
    } else {
      statusLabel = 'Available'
    }
    rows.push({
      providerID,
      name: providerDisplayName(providerID),
      connected,
      statusLabel,
      selectableModelCount,
    })
  }
  return [...rows.filter(row => row.connected), ...rows.filter(row => !row.connected)]
}

export function getModelOptions(_fastMode = false): ModelOption[] {
  const options = [
    getDefaultOptionForUser(),
    ...getOpenHopModelOptions(),
    ...getOpenCodeModelOptions(),
    ...getConfiguredProviderModelOptions(),
  ]

  const seen = new Set<string>()
  const deduped = options.filter(option => {
    if (typeof option.value !== 'string') return true
    if (seen.has(option.value)) return false
    seen.add(option.value)
    return true
  })

  // Keep a pinned custom model selectable even when it is not in the catalog.
  let customModel: ModelSetting = null
  const currentMainLoopModel = getUserSpecifiedModelSetting()
  const initialMainLoopModel = getInitialMainLoopModel()
  if (currentMainLoopModel !== undefined && currentMainLoopModel !== null) {
    customModel = currentMainLoopModel
  } else if (initialMainLoopModel !== null) {
    customModel = initialMainLoopModel
  }
  if (
    customModel !== null &&
    typeof customModel === 'string' &&
    !deduped.some(option => option.value === customModel) &&
    isResolvedModelAvailable(customModel)
  ) {
    deduped.push({
      value: customModel,
      label: customModel,
      description: 'Custom model',
    })
  }

  return deduped
}
