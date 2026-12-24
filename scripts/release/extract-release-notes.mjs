// Extract release notes for a version from the root CHANGELOG.md.
// Usage: VERSION=0.5.0 bun scripts/extract-release-notes.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const versionArg = (process.env.VERSION || "").replace(/^v/i, "");
const scriptDir = dirname(fileURLToPath(import.meta.url));
// This script lives in scripts/release/, so two levels up is the repo root.
const repoRoot = resolve(scriptDir, "../..");

const lines = readFileSync(resolve(repoRoot, "CHANGELOG.md"), "utf8").split(/\r?\n/);
const notes = [];
let inSection = false;
for (const line of lines) {
  const trimmed = line.trim();
  // Anthropic-style `## <semver>` headings; legacy plain-text
  // `version <semver> [date]` headers accepted for safety.
  const match =
    trimmed.match(/^##\s+v?(\S+)/) ?? trimmed.match(/^version\s+v?(\S+)/i);
  if (match) {
    inSection = match[1] === versionArg;
    continue;
  }
  if (inSection && trimmed.startsWith("- ")) notes.push(trimmed);
}

const body = notes.length ? `## Changelog\n\n${notes.join("\n")}\n` : "";
writeFileSync(resolve(repoRoot, "release-notes.md"), body);
console.log(body || `(no CHANGELOG entries found for ${versionArg})`);
