import { getInitialMainLoopModel } from '../../bootstrap/state.js'
import {
  OPENCODE_DEFAULT_PROVIDER,
  formatOpenCodeSelection,
  getDefaultOpenCodeSelection,
  loadOpenCodeConfig,
} from '../../services/opencode/config.js'
import {
  OPENCODE_MODELS,
  type OpenCodeCatalogModel,
} from '../../services/opencode/catalog.js'
import { hasOpenCodePaidAccess } from '../../services/opencode/connect.js'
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
  return {
    value: null,
    label: hasOpenCodePaidAccess()
      ? 'Default (recommended)'
      : 'Default (free models only)',
    description: hasOpenCodePaidAccess()
      ? `Use the selected OpenCode model (currently ${current})`
      : `Free models are unlimited through the embedded OpenHop gateway (currently ${current}). Run /connect to unlock paid models.`,
    descriptionForModel: `Default model (currently ${current})`,
  }
}

function isFreeModelSetting(model: ModelSetting): boolean {
  if (typeof model !== 'string') return false
  const withoutVariant = model.split('#')[0]
  const modelID = withoutVariant.includes('/')
    ? withoutVariant.slice(withoutVariant.lastIndexOf('/') + 1)
    : withoutVariant
  return Boolean(OPENCODE_MODELS[modelID]?.free)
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
  const free: string[] = []
  const paid: string[] = []
  const paidAccess = hasOpenCodePaidAccess()
  for (const model of Object.values(OPENCODE_MODELS)) {
    if (!model.free && !paidAccess) continue
    ;(model.free ? free : paid).push(model.id)
  }
  free.sort()
  paid.sort()

  const options: ModelOption[] = []
  for (const modelID of [...free, ...paid]) {
    const model = OPENCODE_MODELS[modelID]
    if (!model) continue
    options.push(describeCatalogModel(OPENCODE_DEFAULT_PROVIDER, modelID, model))
  }
  return options
}

function getConfiguredProviderModelOptions(): ModelOption[] {
  if (!hasOpenCodePaidAccess()) return []
  const config = loadOpenCodeConfig()
  const options: ModelOption[] = []
  for (const [providerID, provider] of Object.entries(config.providers)) {
    if (providerID === OPENCODE_DEFAULT_PROVIDER) continue
    for (const modelID of Object.keys(provider.models ?? {})) {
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
    !deduped.some(option => option.value === customModel) &&
    (hasOpenCodePaidAccess() || isFreeModelSetting(customModel))
  ) {
    deduped.push({
      value: customModel,
      label: customModel,
      description: 'Custom model',
    })
  }

  return deduped
}
