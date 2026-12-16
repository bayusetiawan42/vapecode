import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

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
      if (imported && imported !== "default" && /^[A-Za-z_$][\w$]*$/.test(imported)) names.add(imported);
      rest = rest.replace(brace[0], "");
    }
  }
  rest = rest.replace(/^\s*,|,\s*$/g, "").trim();
  if (rest && !rest.startsWith("*") && /^[A-Za-z_$][\w$]*$/.test(rest)) defaultNeeded = true;
  return { names, defaultNeeded };
}

const missing = new Map();
const statement =
  /(?:^|\n)\s*(import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']|\b(require|import)\(\s*["']([^"']+)["']\s*\)/g;

for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(statement)) {
    const kind = match[1];
    const typeOnly = Boolean(match[2]);
    const clause = match[3] ?? "";
    const spec = match[4] ?? match[6];
    if (!spec) continue;
    if (spec.startsWith(".") || spec.startsWith("src/") || spec.startsWith("node:") || spec.startsWith("bun:")) continue;
    let ok = true;
    try {
      import.meta.resolve(spec);
    } catch {
      ok = false;
    }
    if (ok) continue;

    const entry = missing.get(spec) ?? { names: new Set(), defaultNeeded: false, importers: new Set(), typeOnly: true };
    entry.importers.add(relative(root, file));
    if (!typeOnly) {
      entry.typeOnly = false;
      if (kind && clause) {
        const parsed = parseNames(clause);
        for (const name of parsed.names) entry.names.add(name);
        entry.defaultNeeded ||= parsed.defaultNeeded;
      }
    }
    missing.set(spec, entry);
  }
}

const result = [...missing.entries()]
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([spec, value]) => ({
    spec,
    typeOnly: value.typeOnly,
    names: [...value.names].sort(),
    defaultNeeded: value.defaultNeeded,
    importers: [...value.importers].sort(),
  }));
console.log(JSON.stringify(result, null, 2));
