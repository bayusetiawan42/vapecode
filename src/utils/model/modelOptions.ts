import { getInitialMainLoopModel } from '../../bootstrap/state.js'
import {
  OPENCODE_DEFAULT_PROVIDER,
  formatOpenCodeSelection,
  getDefaultOpenCodeSelection,
  hasOpenCodeModelAccessSync,
  hasOpenCodePaidAccess,
  loadOpenCodeConfig,
  resolveOpenCodeModel,
} from '../../services/opencode/config.js'
import {
  getOpenCodeModels,
  type OpenCodeCatalogModel,
} from '../../services/opencode/catalog.js'
import { getUserSpecifiedModelSetting, type ModelSetting } from './model.js'

export type ModelOption = {
  value: ModelSetting
  label: string
  description: string
  descriptionForModel?: string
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
      })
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

function getOpenCodeModelOptions(): ModelOption[] {
  const models = getOpenCodeModels()
  const free: string[] = []
  const paid: string[] = []
  const paidAccess = hasOpenCodePaidAccess()
  for (const model of Object.values(models)) {
    if (!model.free && !paidAccess) continue
    ;(model.free ? free : paid).push(model.id)
  }
  free.sort()
  paid.sort()

  const options: ModelOption[] = []
  for (const modelID of [...free, ...paid]) {
    const model = models[modelID]
    if (!model) continue
    options.push(describeCatalogModel(OPENCODE_DEFAULT_PROVIDER, modelID, model))
  }
  return options
}

function getConfiguredProviderModelOptions(): ModelOption[] {
  const config = loadOpenCodeConfig()
  const options: ModelOption[] = []
  for (const [providerID, provider] of Object.entries(config.providers)) {
    if (providerID === OPENCODE_DEFAULT_PROVIDER) continue
    for (const modelID of Object.keys(provider.models ?? {})) {
      if (!isResolvedModelAvailable(`${providerID}/${modelID}`)) continue
      options.push({
        value: `${providerID}/${modelID}`,
        label: modelID,
        description: `${provider.name ?? providerID} · configured provider`,
      })
    }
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
