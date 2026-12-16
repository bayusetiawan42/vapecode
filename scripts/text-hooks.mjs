import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const TEXT_EXTENSIONS = [".md", ".txt"];
const CODE = /\.(?:[cm]?[jt]sx?)$/i;

// Build-time constants that the original bundler inlined. Expose them as
// globals so the reconstructed source can run directly under tsx.
globalThis.MACRO = {
  VERSION: "0.1.0-opencode",
  BUILD_TIME: "",
  PACKAGE_URL: "vapecode",
  NATIVE_PACKAGE_URL: "vapecode",
  FEEDBACK_CHANNEL: "",
  ISSUES_EXPLAINER: "report the issue",
  VERSION_CHANGELOG: "",
};

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && TEXT_EXTENSIONS.some((ext) => url.toLowerCase().endsWith(ext))) {
      const source = readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: `export default ${JSON.stringify(source)};`,
        shortCircuit: true,
      };
    }

    const result = nextLoad(url, context);
    if (
      !result ||
      result.format !== "module" ||
      !url.startsWith("file:") ||
      !CODE.test(url) ||
      !result.source
    ) {
      return result;
    }

    let source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
    const usesRequire = /\brequire\s*\(/.test(source);
    const declaresRequire = /\b(?:const|let|var)\s+require\b|\bfunction\s+require\b/.test(source);
    if (usesRequire && !declaresRequire) {
      source =
        'import { createRequire as __openhopCreateRequire } from "node:module";\n' +
        "const require = __openhopCreateRequire(import.meta.url);\n" +
        source;
      return { ...result, source };
    }
    return result;
  },
});
