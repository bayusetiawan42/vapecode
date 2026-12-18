// Handlers for `vapecode models refresh [--force]` and `vapecode models list [provider]`.
import {
  getCatalog,
  refreshCatalog,
} from '../../services/provider/catalogSync.js';
import { hasOpenCodePaidAccess } from '../../services/provider/config.js';
import { writeToStdout } from '../../utils/process.js';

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
  if (!snapshot) {
    writeToStdout('No synced catalog available; run "vapecode models refresh" first.\n');
    return;
  }
  const providers = Object.values(snapshot.providers)
    .filter(provider => !providerFilter || provider.id === providerFilter)
    .sort((a, b) => a.id.localeCompare(b.id));
  if (providers.length === 0) {
    writeToStdout(
      providerFilter
        ? `No provider "${providerFilter}" in the synced catalog.\n`
        : 'The synced catalog contains no providers.\n',
    );
    return;
  }
  const openCodeAuthorized = hasOpenCodePaidAccess();
  for (const provider of providers) {
    writeToStdout(`${provider.id}${provider.name && provider.name !== provider.id ? ` (${provider.name})` : ''}\n`);
    const models = Object.keys(provider.models).sort();
    for (const modelID of models) {
      const model = provider.models[modelID];
      // Unauthorized users only see genuinely free OpenCode models; paid and
      // zero-cost (`$0`) models stay hidden until /connect.
      if (provider.id === 'opencode' && !openCodeAuthorized && !model?.catalog?.free) {
        continue;
      }
      const label = model?.catalog?.free
        ? `${modelID} (free)`
        : model?.catalog?.zeroCost
          ? `${modelID} ($0)`
          : modelID;
      const api = model?.api ? ` [${model.api}]` : '';
      writeToStdout(`  ${label}${api}\n`);
    }
  }
}
