import { getInitialMainLoopModel } from '../../bootstrap/state.js'
import {
  OPENCODE_DEFAULT_PROVIDER,
  formatOpenCodeSelection,
  getDefaultOpenCodeSelection,
  hasOpenCodeModelAccessSync,
  hasOpenCodePaidAccess,
  isLocalOpenCodeUrl,
  loadOpenCodeConfig,
  resolveOpenCodeModel,
} from '../../services/opencode/config.js'
import {
  getOpenCodeModels,
  getProviderCatalogModels,
  getProviderModelMetadata,
  listCatalogProviders,
  type OpenCodeCatalogModel,
} from '../../services/opencode/catalogSync.js'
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
  const paidAccess = hasOpenCodePaidAccess()
  return {
    value: null,
    label: paidAccess ? 'Default (recommended)' : 'Default (free models only)',
    description: paidAccess
      ? `Use the selected OpenCode model (currently ${current})`
      : `Free models are unlimited through the embedded OpenHop gateway (currently ${current}). Run /connect to unlock paid models.`,
    descriptionForModel: `Default model (currently ${current})`,
  }
}

function isResolvedModelAvailable(model: string): boolean {
  try {
    const resolved = resolveOpenCodeModel(model)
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
  const traits = [
    model.free ? 'free' : null,
    model.reasoning ? 'reasoning' : null,
    model.vision ? 'vision' : null,
    model.tools ? 'tools' : null,
  ].filter(Boolean)
  return {
    value: `${providerID}/${modelID}`,
    label: model.free ? `${modelID} (free)` : modelID,
    description: `${context} · ${output}${traits.length ? ` · ${traits.join(' · ')}` : ''}`,
    descriptionForModel: `${modelID} - ${context}, ${output}${model.free ? ', free' : ''}`,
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
  const paidAccess =
    providerID === OPENCODE_DEFAULT_PROVIDER
      ? hasOpenCodePaidAccess()
      : hasOpenCodeModelAccessSync({ providerID })
  const free: ModelOption[] = []
  const paid: ModelOption[] = []
  const seen = new Set<string>()
  for (const model of Object.values(catalogModels)) {
    const value = `${providerID}/${model.id}`
    if (seen.has(value)) continue
    seen.add(value)
    if (model.free) {
      free.push(describeCatalogModel(providerID, model.id, model))
    } else if (paidAccess || isResolvedModelAvailable(value)) {
      paid.push(describeCatalogModel(providerID, model.id, model))
    }
  }
  for (const modelID of Object.keys(configuredModels ?? {})) {
    const value = `${providerID}/${modelID}`
    if (seen.has(value)) continue
    seen.add(value)
    if (!isResolvedModelAvailable(value)) continue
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
  for (const id of PREFERRED_PROVIDER_ORDER) {
    if (id === OPENCODE_DEFAULT_PROVIDER) continue
    if (config.providers[id] || Object.keys(getProviderCatalogModels(id)).length > 0) {
      push(id)
    }
  }
  for (const provider of listCatalogProviders()) {
    push(provider.id)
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
