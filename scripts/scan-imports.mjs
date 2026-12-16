import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.argv[2] ?? "src";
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

const specs = new Map();
const patterns = [
  /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];

for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const spec = match[1];
      if (!spec || spec.startsWith(".") || spec.startsWith("src/")) continue;
      if (spec.startsWith("bun:") || spec.startsWith("node:")) continue;
      if (spec.startsWith("data:") || spec.startsWith("http:") || spec.startsWith("https:")) continue;
      const parts = spec.split("/");
      const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      const entry = specs.get(name) ?? { count: 0, files: new Set() };
      entry.count += 1;
      entry.files.add(relative(root, file));
      specs.set(name, entry);
    }
  }
}

const result = [...specs.entries()]
  .map(([name, value]) => ({ name, count: value.count, files: value.files.size }))
  .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

console.log(JSON.stringify({ files: files.length, packages: result }, null, 2));
