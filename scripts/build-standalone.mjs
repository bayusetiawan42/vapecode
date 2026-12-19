// Builds a single-file standalone Vapecode CLI bundle.
// Usage: node scripts/build-standalone.mjs [--out dist/vapecode.mjs]
import { build } from "esbuild";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outArgIndex = process.argv.indexOf("--out");
const outFile = resolve(
  root,
  outArgIndex !== -1 && process.argv[outArgIndex + 1]
    ? process.argv[outArgIndex + 1]
    : "dist/vapecode.mjs",
);

const MACRO = {
  VERSION: "0.4.6-opencode",
  BUILD_TIME: new Date().toISOString(),
  PACKAGE_URL: "vapecode",
  NATIVE_PACKAGE_URL: "vapecode",
  FEEDBACK_CHANNEL: "",
  ISSUES_EXPLAINER: "report the issue",
  VERSION_CHANGELOG: "",
};

const result = await build({
  absWorkingDir: root,
  entryPoints: ["src/entrypoints/cli.tsx"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: outFile,
  write: false,
  logLevel: "silent",
  minify: true,
  legalComments: "none",
  alias: {
    "bun:bundle": "./src/bun-bundle.ts",
    "unicorn-magic": "./src/vendor-stubs/unicorn-magic.ts",
    "color-diff-napi": "./src/native-ts/color-diff/index.ts",
    "vscode-jsonrpc/node.js": "./node_modules/vscode-jsonrpc/lib/node/main.js",
  },
  loader: { ".md": "text", ".txt": "text" },
  packages: "bundle",
  banner: {
    js:
      `import { createRequire as __vc_createRequire } from "node:module"; ` +
      `globalThis.MACRO ??= ${JSON.stringify(MACRO)};`,
  },
});

let code = result.outputFiles[0].text;

// esbuild's ESM helper for dynamic require() throws in a bundled single-file
// build. Replace it with a createRequire(import.meta.url) wrapper that falls
// back to an empty object for optional native dependencies. With minification
// esbuild mangles the helper's variable name and formatting, so locate it via
// its distinctive error string and capture whatever name was assigned.
const helperPatterns = [
  /var (\w+)\s*=\s*\/\* ?@__PURE__ ?\*\/[\s\S]*?Dynamic require of[\s\S]*?\}\);/,
  /var (\w+)\s*=\s*\/\* ?@__PURE__ ?\*\/[\s\S]*?Dynamic require of[\s\S]*?\};?/,
  /var (\w+)\s*=[\s\S]{0,200}?Dynamic require of[\s\S]*?\}\);/,
];

let helperName = null;
for (const pattern of helperPatterns) {
  const match = pattern.exec(code);
  if (match) {
    helperName = match[1];
    code = code.replace(
      match[0],
      () =>
        `var __vc_require = __vc_createRequire(import.meta.url);\n` +
        `var ${helperName} = (name) => { try { return __vc_require(name); } catch { return {}; } };`,
    );
    break;
  }
}

if (!helperName) {
  console.error("Could not find esbuild __require helper in bundle output.");
  process.exit(1);
}

await mkdir(dirname(outFile), { recursive: true });
await writeFile(outFile, code, "utf8");
if (process.platform !== "win32") {
  await chmod(outFile, 0o755);
}
const size = (await readFile(outFile)).length;
console.log(`Built ${outFile} (${(size / 1024 / 1024).toFixed(1)} MB)`);
