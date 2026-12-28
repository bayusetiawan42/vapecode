// Validates the release asset contract before publishing:
//   node scripts/check-release-assets.mjs <dir>
// Ensures every required gzip asset, installer/updater script, and SHA256SUMS
// entry is present and matches, and that no legacy raw assets are shipped.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createGunzip } from "node:zlib";

const REQUIRED = [
  "SHA256SUMS",
  "install.ps1",
  "install.sh",
  "update.ps1",
  "update.sh",
  "vapecode-darwin-arm64.gz",
  "vapecode-darwin-x64.gz",
  "vapecode-linux-arm64.gz",
  "vapecode-linux-x64.gz",
  "vapecode-windows-x64.exe.gz",
  "vapecode.mjs.gz",
];

const OPTIONAL = ["SHA256SUMS.sig"];

const LEGACY_RAW = [
  "vapecode-darwin-arm64",
  "vapecode-darwin-x64",
  "vapecode-linux-arm64",
  "vapecode-linux-x64",
  "vapecode-windows-x64.exe",
  "vapecode.mjs",
];

const dir = process.argv[2];
if (!dir) {
  console.error("Usage: node scripts/check-release-assets.mjs <dir>");
  process.exit(1);
}

const dirPath = resolve(dir);
if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
  console.error(`check-release-assets: not a directory: ${dir}`);
  process.exit(1);
}

const files = readdirSync(dirPath, { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name)
  .sort();
const fileSet = new Set(files);
const requiredSet = new Set(REQUIRED);

const errors = [];

for (const name of REQUIRED) {
  if (!fileSet.has(name)) errors.push(`missing required asset: ${name}`);
  else if (statSync(join(dirPath, name)).size === 0) errors.push(`empty required asset: ${name}`);
}

for (const name of LEGACY_RAW) {
  if (fileSet.has(name)) errors.push(`legacy raw asset must not be published: ${name}`);
}

for (const name of files) {
  if (!requiredSet.has(name) && !LEGACY_RAW.includes(name) && !OPTIONAL.includes(name)) {
    errors.push(`unexpected asset in release directory: ${name}`);
  }
}

for (const name of OPTIONAL) {
  if (fileSet.has(name) && statSync(join(dirPath, name)).size === 0) {
    errors.push(`empty optional asset: ${name}`);
  }
}

const sha256 = (path) =>
  new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", rejectPromise);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });

const verifyGzip = (path) =>
  new Promise((resolvePromise, rejectPromise) => {
    let bytes = 0;
    const input = createReadStream(path);
    const gunzip = createGunzip();
    const fail = (error) => {
      input.destroy();
      gunzip.destroy();
      rejectPromise(error);
    };
    input.on("error", fail);
    gunzip.on("error", fail);
    gunzip.on("data", (chunk) => {
      bytes += chunk.length;
    });
    gunzip.on("end", () => resolvePromise(bytes));
    input.pipe(gunzip);
  });

if (!errors.length) {
  const sums = readFileSync(join(dirPath, "SHA256SUMS"), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const expectedSums = new Map();
  for (const line of sums) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!match) {
      errors.push(`malformed SHA256SUMS line: ${line}`);
      continue;
    }
    expectedSums.set(match[2], match[1]);
  }

  const expectedFiles = REQUIRED.filter((name) => name !== "SHA256SUMS" && !OPTIONAL.includes(name));
  for (const name of expectedFiles) {
    if (!expectedSums.has(name)) {
      errors.push(`SHA256SUMS missing entry for: ${name}`);
    }
  }
  for (const name of expectedSums.keys()) {
    if (!expectedFiles.includes(name)) {
      errors.push(`SHA256SUMS has unexpected entry: ${name}`);
    }
  }

  for (const name of expectedFiles) {
    if (!fileSet.has(name)) continue;
    const path = join(dirPath, name);
    const actual = await sha256(path);
    const expected = expectedSums.get(name);
    if (expected && actual !== expected) {
      errors.push(`SHA256SUMS mismatch for ${name}: expected ${expected}, got ${actual}`);
    }
    if (name.endsWith(".gz")) {
      try {
        const bytes = await verifyGzip(path);
        if (bytes === 0) errors.push(`gzip asset decompresses to empty output: ${name}`);
      } catch (error) {
        errors.push(`invalid gzip asset ${name}: ${error.message}`);
      }
    }
  }
}

if (errors.length) {
  for (const error of errors) console.error(`check-release-assets: ${error}`);
  process.exit(1);
}

console.log(`check-release-assets: OK (${files.length} files in ${dirPath})`);
