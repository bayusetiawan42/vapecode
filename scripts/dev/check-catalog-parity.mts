// Dev verification: compare Vapecode's normalized models.dev catalog against
// OpenCode's bundled provider catalogs (references/opencode/packages/ai/src/providers/catalog).
//
// Usage: npm run catalog:parity [-- --catalog <path>]
// Defaults to scripts/fixtures/models-catalog.json (no network needed).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeCatalog } from '../../src/services/provider/catalogSync.ts'

const REFERENCE_DIR = join(
  process.cwd(),
  'references',
  'opencode',
  'packages',
  'ai',
  'src',
  'providers',
  'catalog',
)

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const catalogPath = argValue('--catalog') ?? join(process.cwd(), 'scripts', 'fixtures', 'models-catalog.json')
if (!existsSync(catalogPath)) {
  console.error(`Catalog file not found: ${catalogPath}`)
  process.exit(1)
}

const raw = JSON.parse(readFileSync(catalogPath, 'utf8'))
const normalized = normalizeCatalog(raw)

interface Mismatch {
  provider: string
  model: string
  field: string
  expected: unknown
  actual: unknown
}

const mismatches: Mismatch[] = []
let compared = 0

for (const provider of Object.values(normalized)) {
  const referenceFile = join(REFERENCE_DIR, `${provider.id}.json`)
  if (!existsSync(referenceFile)) continue
  const reference = JSON.parse(readFileSync(referenceFile, 'utf8')) as Record<
    string,
    Record<string, any>
  >
  for (const model of Object.values(provider.models)) {
    // Find the reference entry for the model: preferred API first, then any.
    let referenceApi: string | undefined
    let referenceModel: Record<string, any> | undefined
    const preferred = reference[model.catalog.api]?.[model.id]
    if (preferred) {
      referenceApi = model.catalog.api
      referenceModel = preferred
    } else {
      for (const [api, models] of Object.entries(reference)) {
        if (models[model.id]) {
          referenceApi = api
          referenceModel = models[model.id]
          break
        }
      }
    }
    if (!referenceModel) continue
    compared += 1
    const check = (field: string, expected: unknown, actual: unknown) => {
      if (expected !== actual) {
        mismatches.push({ provider: provider.id, model: model.id, field, expected, actual })
      }
    }
    // The reference catalog is grouped by API name; our selected api must match
    // the API bucket the model actually lives in.
    check('api', referenceApi, model.catalog.api)
    check('context', referenceModel.limits?.context, model.catalog.context)
    check('output', referenceModel.limits?.output, model.catalog.output)
    check('inputPrice', referenceModel.cost?.text?.input?.price, model.catalog.inputPrice)
    check('outputPrice', referenceModel.cost?.text?.output?.price, model.catalog.outputPrice)
    check(
      'cacheReadPrice',
      referenceModel.cost?.text?.input?.cache?.read ?? 0,
      model.catalog.cacheReadPrice,
    )
    check(
      'reasoning',
      Boolean(referenceModel.capabilities?.reasoning?.supported),
      model.catalog.reasoning,
    )
    // The reference catalog is the output of OpenCode's generator; `compatibility`
    // is only emitted when it differs from the API default. Vapecode also derives
    // a reasoning field from provider defaults, so compare what the catalog
    // explicitly declares.
    if (referenceModel.compatibility?.reasoningField !== undefined) {
      check(
        'reasoningField',
        referenceModel.compatibility.reasoningField,
        model.apis[referenceApi ?? '']?.compatibility?.reasoningField,
      )
    }
    // Reasoning effort metadata (OpenCode bundles carry richer capability data
    // than models.dev). Compare the fields the reference explicitly declares.
    const refReasoning = referenceModel.capabilities?.reasoning
    if (Array.isArray(refReasoning?.effort)) {
      check(
        'reasoningEfforts',
        JSON.stringify(refReasoning.effort),
        JSON.stringify(model.catalog.reasoningEfforts ?? null),
      )
    }
    if (refReasoning?.toggle !== undefined) {
      check('reasoningToggle', refReasoning.toggle === true, model.catalog.reasoningToggle === true)
    }
    if (refReasoning?.budget !== undefined) {
      check(
        'reasoningBudget',
        JSON.stringify(refReasoning.budget),
        JSON.stringify(model.catalog.reasoningBudget ?? null),
      )
    }
    if (refReasoning?.default !== undefined) {
      check(
        'reasoningDefault',
        JSON.stringify(refReasoning.default),
        JSON.stringify(model.catalog.reasoningDefault ?? null),
      )
    }
  }
}

if (compared === 0) {
  console.log('No reference models matched the fixture entries; nothing to compare.')
}

if (mismatches.length === 0) {
  console.log(`PASS catalog parity (${compared} models compared against references/opencode)`)
  process.exit(0)
}

console.error(`Catalog parity drift for ${mismatches.length} field(s):`)
for (const miss of mismatches) {
  console.error(
    `  ${miss.provider}/${miss.model} ${miss.field}: expected ${JSON.stringify(miss.expected)}, got ${JSON.stringify(miss.actual)}`,
  )
}
process.exit(1)
