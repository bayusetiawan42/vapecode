// Bun runtime preload: mirrors the old scripts/text-hooks.mjs Node hooks.
// Loaded automatically via bunfig.toml (preload) or `bun --preload`.
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import "../../src/macro.ts";

const TEXT_EXTENSIONS = [".md", ".txt"];

// Resolve aliases matching tsconfig `paths` so runtime imports/requires work
// even when Bun's tsconfig path handling doesn't cover a given form.
const ALIASES = {
  "bun:bundle": resolvePath("src/bun-bundle.ts"),
  "unicorn-magic": resolvePath("src/vendor-stubs/unicorn-magic.ts"),
  "color-diff-napi": resolvePath("src/native-ts/color-diff/index.ts"),
  "vscode-jsonrpc/node.js": resolvePath("node_modules/vscode-jsonrpc/lib/node/main.js"),
};

Bun.plugin({
  name: "vapecode-text-and-aliases",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      const alias = ALIASES[args.path];
      if (alias) return { path: alias };
      return undefined;
    });

    build.onLoad({ filter: /\.(?:md|txt)$/i }, (args) => {
      const text = readFileSync(args.path, "utf8");
      // Export as a JS string module (raw text loader would not provide a
      // default export that `.md` imports and `.txt` requires expect).
      return {
        contents: `export default ${JSON.stringify(text)};`,
        loader: "js",
      };
    });
  },
});
