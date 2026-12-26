import { getInitialMainLoopModel } from '../../bootstrap/state.js'
import {
  OPENCODE_DEFAULT_PROVIDER,
  formatOpenCodeSelection,
  getDefaultOpenCodeSelection,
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
      ? `Use the selected OpenCode model (currently ${current})`
      : `Free models work two ways (currently ${current}): anonymously through the OpenHop gateway with no sign-in, or via your account after /connect — which also unlocks paid and $0 models on a paid plan, and brings every other provider in with your own API key.`,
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
    if (resolved.providerID === OPENCODE_DEFAULT_PROVIDER) {
      return resolved.free || hasOpenCodePaidPlanAccess()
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
  const traits = [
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
  const isOpenCodeProvider = providerID === OPENCODE_DEFAULT_PROVIDER
  const paidAccess = isOpenCodeProvider
    ? hasOpenCodePaidPlanAccess()
    : hasOpenCodeModelAccessSync({
        providerID,
        provider: loadOpenCodeConfig().providers[providerID],
      })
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
    } else if (paidAccess) {
      paid.push(describeCatalogModel(providerID, model.id, model))
    }
  }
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
    if (id === OPENCODE_DEFAULT_PROVIDER) continue
    if (config.providers[id] || Object.keys(getProviderCatalogModels(id)).length > 0) {
      push(id)
    }
  }
  for (const id of Object.keys(config.providers)) {
    push(id)
  }
  return result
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

function getConfiguredProviderModelOptions(): ModelOption[] {
  const config = loadOpenCodeConfig()
  const options: ModelOption[] = []
  for (const providerID of orderedProviderIDs()) {
    if (providerID === OPENCODE_DEFAULT_PROVIDER) continue
    const catalogModels =
      getProviderCatalogModels(providerID) ??
      getProviderCatalogModels(catalogProviderIdFor(providerID)) ??
      {}
    addProviderModelOptions(
      options,
      providerID,
      catalogModels,
      config.providers[providerID]?.models,
    )
  }
  return options
}

export function getModelOptions(_fastMode = false): ModelOption[] {
  const options = [
    getDefaultOptionForUser(),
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
