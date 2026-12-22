// Builds a single-file standalone Vapecode CLI bundle using Bun.build.
// Usage: bun scripts/build/build-standalone.mjs [--out dist/vapecode.mjs]
import { readFileSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outArgIndex = process.argv.indexOf("--out");
const outFile = resolve(
  root,
  outArgIndex !== -1 && process.argv[outArgIndex + 1]
    ? process.argv[outArgIndex + 1]
    : "dist/vapecode.mjs",
);

const ALIASES = {
  "bun:bundle": resolve(root, "src/bun-bundle.ts"),
  "unicorn-magic": resolve(root, "src/vendor-stubs/unicorn-magic.ts"),
  "color-diff-napi": resolve(root, "src/native-ts/color-diff/index.ts"),
  "vscode-jsonrpc/node.js": resolve(root, "node_modules/vscode-jsonrpc/lib/node/main.js"),
};

const result = await Bun.build({
  entrypoints: [resolve(root, "src/entrypoints/cli.tsx")],
  target: "bun",
  format: "esm",
  minify: true,
  write: false,
  // bun:bundle feature() gates enabled in vapecode (mirrors src/bun-bundle.ts
  // and the `dev` script's --feature flags). Without these, Bun inlines
  // feature('...') as false and the shim's Set is never consulted.
  features: ["TRANSCRIPT_CLASSIFIER", "BUILTIN_EXPLORE_PLAN_AGENTS", "FORK_SUBAGENT"],
  plugins: [
    {
      name: "vapecode-bundle-aliases-and-text",
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          const alias = ALIASES[args.path];
          if (alias) return { path: alias };
          return undefined;
        });
        build.onLoad({ filter: /\.(?:md|txt)$/i }, (args) => {
          const text = readFileSync(args.path, "utf8");
          // Export as a JS string module so both `import x from "*.md"` and
          // `require("*.txt")` see the file contents.
          return {
            contents: `export default ${JSON.stringify(text)};`,
            loader: "js",
          };
        });
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

if (result.outputs.length !== 1) {
  console.error(`Expected a single bundle output, got ${result.outputs.length}.`);
  process.exit(1);
}

const output = result.outputs[0];
const code = await output.text();

await mkdir(dirname(outFile), { recursive: true });
await writeFile(outFile, code, "utf8");

const size = (await stat(outFile)).size;
console.log(`Built ${outFile} (${(size / 1024 / 1024).toFixed(1)} MB)`);
