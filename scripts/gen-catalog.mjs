import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const source = resolve("references/opencode/packages/ai/src/providers/catalog/opencode.json");
const target = resolve("src/services/opencode/catalog.ts");
const catalog = JSON.parse(readFileSync(source, "utf8"));

const models = {};
for (const [api, group] of Object.entries(catalog)) {
  for (const [id, entry] of Object.entries(group ?? {})) {
    const inputPrice = entry?.cost?.text?.input?.price;
    const outputPrice = entry?.cost?.text?.output?.price;
    const free = inputPrice === 0 && outputPrice === 0;
    models[id] = {
      id,
      api,
      context: entry?.limits?.context ?? 200000,
      input: entry?.limits?.input ?? entry?.limits?.context ?? 200000,
      output: entry?.limits?.output ?? 32000,
      inputPrice: inputPrice ?? 0,
      outputPrice: outputPrice ?? 0,
      cacheReadPrice: entry?.cost?.text?.input?.cache?.read ?? 0,
      cacheWritePrice: entry?.cost?.text?.input?.cache?.write ?? 0,
      free,
      reasoning: Boolean(entry?.capabilities?.reasoning?.supported),
      tools: Boolean(entry?.capabilities?.tools?.supported),
      temperature: Boolean(entry?.capabilities?.temperature),
      vision: Array.isArray(entry?.modalities?.input)
        ? entry.modalities.input.some((m) => typeof m === "string" && m.startsWith("image"))
        : false,
      reasoningField: entry?.compatibility?.reasoningField ?? "reasoning_content",
    };
  }
}

const ordered = Object.fromEntries(
  Object.entries(models).sort(([a], [b]) => a.localeCompare(b)),
);

const body = `// Generated from OpenCode's model catalog (references/opencode/packages/ai/src/providers/catalog/opencode.json).
// Only metadata needed by the provider bridge and model picker is kept here.

export type OpenCodeCatalogApi =
  | "chat-completions"
  | "messages"
  | "responses"
  | "generate-content"
  | "interactions"
  | "mistral-chat";

export interface OpenCodeCatalogModel {
  id: string;
  api: OpenCodeCatalogApi;
  context: number;
  input: number;
  output: number;
  inputPrice: number;
  outputPrice: number;
  cacheReadPrice: number;
  cacheWritePrice: number;
  free: boolean;
  reasoning: boolean;
  tools: boolean;
  temperature: boolean;
  vision: boolean;
  reasoningField: string;
}

export const OPENCODE_MODELS: Record<string, OpenCodeCatalogModel> = ${JSON.stringify(ordered, null, 2)} as const;

export const OPENCODE_FREE_MODELS: string[] = Object.values(OPENCODE_MODELS)
  .filter((model) => model.free)
  .map((model) => model.id)
  .sort();

export function getOpenCodeCatalogModel(id: string): OpenCodeCatalogModel | undefined {
  return OPENCODE_MODELS[id];
}
`;

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, body);
console.log(JSON.stringify({ models: Object.keys(models).length, free: Object.values(models).filter((m) => m.free).map((m) => `${m.api}:${m.id}`) }, null, 2));
