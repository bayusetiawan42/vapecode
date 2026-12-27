// Handlers for `vapecode models refresh [--force]` and `vapecode models list [provider]`.
import {
  getCatalog,
  refreshCatalog,
} from '../../services/provider/catalogSync.js';
import {
  NINEROUTER_PROVIDER_ID,
  getNineRouterModelOwner,
  probeNineRouterModels,
} from '../../services/provider/ninerouter.js';
import { loadOpenCodeConfig } from '../../services/provider/config.js';
import { writeToStdout } from '../../utils/shell/process.js';

function formatTimestamp(ms: number | undefined): string {
  if (!ms) return 'unknown';
  try {
    return new Date(ms).toISOString();
  } catch {
    return 'unknown';
  }
}

export async function vapecodeModelsRefreshHandler(
  options: { force?: boolean } = {},
): Promise<void> {
  const result = await refreshCatalog({ force: options.force });
  if (!result.ok) {
    process.stderr.write(`error: ${result.error ?? 'Failed to refresh model catalog.'}\n`);
    process.exit(1);
  }
  const source = result.source ?? 'unknown';
  const status = result.fromCache ? 'cached' : 'synced';
  writeToStdout(`Catalog ${status} from ${source}\n`);
  writeToStdout(
    `Providers: ${result.providers ?? 0}, models: ${result.models ?? 0}, updated: ${formatTimestamp(result.updatedAt)}\n`,
  );
  process.exit(0);
}

export async function vapecodeModelsListHandler(providerFilter?: string): Promise<void> {
  const snapshot = getCatalog();
  const includeNineRouter = !providerFilter || providerFilter === NINEROUTER_PROVIDER_ID;
  const nineRouter = includeNineRouter
    ? await probeNineRouterModels({
        provider: loadOpenCodeConfig().providers[NINEROUTER_PROVIDER_ID],
      })
    : undefined;
  const nineRouterModelIDs =
    nineRouter?.status === 'running' ? Object.keys(nineRouter.models).sort() : [];
  if (!snapshot && nineRouterModelIDs.length === 0) {
    if (providerFilter === NINEROUTER_PROVIDER_ID && nineRouter) {
      writeToStdout(
        `9Router is ${nineRouter.status} at ${nineRouter.baseURL}${nineRouter.error ? `: ${nineRouter.error}` : ''}\n`,
      );
      return;
    }
    writeToStdout('No synced catalog available; run "vapecode models refresh" first.\n');
    return;
  }
  const providers = snapshot
    ? Object.values(snapshot.providers)
        .filter(provider => !providerFilter || provider.id === providerFilter)
        .sort((a, b) => a.id.localeCompare(b.id))
    : [];
  const showNineRouter =
    includeNineRouter && (nineRouterModelIDs.length > 0 || providerFilter === NINEROUTER_PROVIDER_ID);
  if (providers.length === 0 && !showNineRouter) {
    writeToStdout(
      providerFilter
        ? `No provider "${providerFilter}" in the synced catalog.\n`
        : 'The synced catalog contains no providers.\n',
    );
    return;
  }
  for (const provider of providers) {
    if (provider.id === NINEROUTER_PROVIDER_ID && nineRouterModelIDs.length > 0) continue;
    writeToStdout(`${provider.id}${provider.name && provider.name !== provider.id ? ` (${provider.name})` : ''}\n`);
    const models = Object.keys(provider.models).sort();
    for (const modelID of models) {
      const model = provider.models[modelID];
      const label = model?.catalog?.free
        ? `${modelID} (free)`
        : model?.catalog?.zeroCost
          ? `${modelID} ($0)`
          : modelID;
      const api = model?.api ? ` [${model.api}]` : '';
      writeToStdout(`  ${label}${api}\n`);
    }
  }
  if (showNineRouter) {
    if (nineRouterModelIDs.length > 0) {
      writeToStdout('9router (9Router)\n');
      for (const modelID of nineRouterModelIDs) {
        const owner = getNineRouterModelOwner(modelID);
        writeToStdout(`  ${modelID}${owner ? ` (${owner})` : ''} [chat-completions]\n`);
      }
    } else if (providerFilter === NINEROUTER_PROVIDER_ID && nineRouter) {
      writeToStdout(
        `9router (9Router) — ${nineRouter.status} at ${nineRouter.baseURL}${nineRouter.error ? `: ${nineRouter.error}` : ''}\n`,
      );
    }
  }
}
