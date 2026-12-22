// Shared release asset helper used by the release workflow:
//   node scripts/compress-release.mjs gzip <file>...  -> writes <file>.gz (level 9, deterministic)
//   node scripts/compress-release.mjs sums <dir>      -> writes <dir>/SHA256SUMS (GNU coreutils format)
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { gzipSync, constants as zlibConstants } from "node:zlib";

const usage = () => {
  console.error(
    "Usage:\n" +
      "  node scripts/compress-release.mjs gzip <file>...\n" +
      "  node scripts/compress-release.mjs sums <dir>",
  );
};

const [, , command, ...args] = process.argv;

if (!command || (command !== "gzip" && command !== "sums")) {
  usage();
  process.exit(1);
}

if (command === "gzip") {
  if (args.length === 0) {
    usage();
    process.exit(1);
  }
  let failed = false;
  for (const input of args) {
    const inputPath = resolve(input);
    if (!existsSync(inputPath) || !statSync(inputPath).isFile()) {
      console.error(`compress-release: input file not found: ${input}`);
      failed = true;
      continue;
    }
    const data = readFileSync(inputPath);
    // Deterministic gzip: no original filename embedded, level 9, zlib header mtime 0.
    const compressed = gzipSync(data, { level: zlibConstants.Z_BEST_COMPRESSION });
    const outputPath = `${inputPath}.gz`;
    writeFileSync(outputPath, compressed);
    console.log(`gz ${outputPath}`);
  }
  if (failed) process.exit(1);
} else {
  if (args.length !== 1) {
    usage();
    process.exit(1);
  }
  const dir = resolve(args[0]);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`compress-release: not a directory: ${args[0]}`);
    process.exit(1);
  }
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== "SHA256SUMS")
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const lines = files.map((name) => {
    const hash = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
    return `${hash}  ${basename(name)}\n`;
  });
  const sumsPath = join(dir, "SHA256SUMS");
  writeFileSync(sumsPath, lines.join(""), "utf8");
  console.log(`sums ${sumsPath}`);
}
