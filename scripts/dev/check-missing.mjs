import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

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
  const candidates = [];
  const stripped = base.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  candidates.push(base, stripped);
  for (const ext of EXTENSIONS) {
    candidates.push(base + ext);
    candidates.push(stripped + ext);
  }
  for (const ext of EXTENSIONS) {
    candidates.push(join(base, "index" + ext));
  }
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

const missing = new Map();
const typeOnlyMissing = new Map();
const pattern =
  /(?:^|\n)\s*(?:import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']\s*\)|\bimport\(\s*["']([^"']+)["']\s*\)/g;

for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(pattern)) {
    const isTypeOnly = Boolean(match[1]);
    const spec = match[2] ?? match[3] ?? match[4];
    if (!spec) continue;
    if (!spec.startsWith(".") && !spec.startsWith("src/")) continue;
    const base = spec.startsWith("src/") ? join(root, spec.slice(4)) : resolve(dirname(file), spec);
    if (resolveLocal(base)) continue;
    const entry = relative(root, file);
    const bucket = isTypeOnly ? typeOnlyMissing : missing;
    if (!bucket.has(spec)) bucket.set(spec, new Set());
    bucket.get(spec).add(entry);
  }
}

const format = (map) =>
  [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([spec, importers]) => ({ spec, count: importers.size, importers: [...importers].sort() }));

console.log(JSON.stringify({ runtime: format(missing), typeOnly: format(typeOnlyMissing) }, null, 2));
