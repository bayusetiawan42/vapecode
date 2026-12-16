import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

const root = resolve("src");
const files = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path);
    else if (/\.(?:[cm]?[jt]sx?)$/.test(name)) files.push(path);
  }
}
walk(root);

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".d.ts", ".json"];

function resolveLocal(base) {
  const stripped = base.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const candidates = [base, stripped];
  for (const ext of EXTENSIONS) {
    candidates.push(base + ext, stripped + ext);
  }
  for (const ext of EXTENSIONS) {
    candidates.push(join(base, "index" + ext));
  }
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

function parseNames(clause) {
  const names = new Set();
  let defaultNeeded = false;
  let rest = clause.trim();

  const brace = rest.match(/\{([\s\S]*?)\}/);
  if (brace) {
    for (const raw of brace[1].split(",")) {
      let entry = raw.trim();
      if (!entry || entry.startsWith("type ")) continue;
      entry = entry.replace(/^type\s+/, "");
      const imported = entry.split(/\s+as\s+/)[0].trim();
      if (!imported || imported === "default") continue;
      if (/^[A-Za-z_$][\w$]*$/.test(imported)) names.add(imported);
      rest = rest.replace(brace[0], "");
    }
  }
  rest = rest.replace(/^\s*,|,\s*$/g, "").trim();
  if (rest && !rest.startsWith("*") && /^[A-Za-z_$][\w$]*$/.test(rest)) {
    defaultNeeded = true;
  }
  return { names, defaultNeeded };
}

const stubs = new Map();
const assetImports = new Set();
const statement =
  /(?:^|\n)\s*(import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|\b(require|import)\(\s*["']([^"']+)["']\s*\)/g;

for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(statement)) {
    const kind = match[1];
    const typeOnly = Boolean(match[2]);
    const clause = match[3] ?? "";
    const spec = match[4] ?? match[5] ?? match[7];
    if (!spec) continue;
    if (typeOnly) continue;
    if (!spec.startsWith(".") && !spec.startsWith("src/")) continue;

    const base = spec.startsWith("src/") ? join(root, spec.slice(4)) : resolve(dirname(file), spec);
    if (resolveLocal(base)) continue;

    const ext = extname(base).toLowerCase();
    const isAsset = [".md", ".txt", ".json", ".html", ".sql", ".yaml", ".yml", ".svg", ".png", ".wasm"].includes(ext);
    const stubPath = isAsset ? base : base.replace(/\.(?:js|jsx|mjs|cjs)$/, "") + ".ts";

    const entry = stubs.get(stubPath) ?? { names: new Set(), defaultNeeded: false, asset: isAsset, ext };
    if (kind === "import" && clause) {
      const parsed = parseNames(clause);
      for (const name of parsed.names) entry.names.add(name);
      entry.defaultNeeded ||= parsed.defaultNeeded;
    } else if (kind === "export" && clause && !clause.startsWith("*")) {
      const parsed = parseNames(clause);
      for (const name of parsed.names) entry.names.add(name);
    }
    stubs.set(stubPath, entry);
    if (isAsset) assetImports.add(spec);
  }
}

let created = 0;
for (const [path, entry] of stubs) {
  if (existsSync(path)) continue;
  mkdirSync(dirname(path), { recursive: true });
  if (entry.asset) {
    const body = entry.ext === ".json" ? "{}\n" : "";
    writeFileSync(path, body);
  } else {
    const lines = [
      "// Reconstructed stub for a module omitted from the leak archive (source maps",
      "// strip type-only and feature-gated files). Kept minimal until implemented.",
    ];
    for (const name of [...entry.names].sort()) {
      lines.push(`export const ${name}: any = undefined;`);
    }
    if (entry.defaultNeeded) lines.push("export default undefined;");
    if (!entry.names.size && !entry.defaultNeeded) lines.push("export {};");
    writeFileSync(path, lines.join("\n") + "\n");
  }
  created += 1;
}

console.log(JSON.stringify({ stubs: stubs.size, created, assetImports: [...assetImports].sort() }, null, 2));
