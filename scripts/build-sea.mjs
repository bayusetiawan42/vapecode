// Builds a native single-file Vapecode executable for the current platform
// using Node's built-in Single Executable Application builder (--build-sea,
// requires Node 26+). Produces dist/vapecode(.exe).
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile, chmod, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const platform = process.platform;
const arch = process.arch;
const exeName = platform === "win32" ? "vapecode.exe" : "vapecode";
const bundlePath = resolve(root, "dist/vapecode.mjs");
const outPath = resolve(root, "dist", exeName);

const [major] = process.versions.node.split(".").map(Number);
if (major < 26) {
  console.error(
    `Native executable builds require Node 26+ (found ${process.version}). ` +
      `Use "npm run build:standalone" for the portable .mjs bundle instead.`,
  );
  process.exit(1);
}

await mkdir(resolve(root, "dist"), { recursive: true });

try {
  await stat(bundlePath);
} catch {
  execFileSync(process.execPath, [resolve(root, "scripts/build-standalone.mjs")], {
    stdio: "inherit",
    cwd: root,
  });
}

const staging = await mkdtemp(join(tmpdir(), "vapecode-sea-"));
try {
  const main = join(staging, "vapecode.mjs");
  await copyFile(bundlePath, main);

  const configPath = join(staging, "sea.json");
  await writeFile(
    configPath,
    JSON.stringify({
      main: "vapecode.mjs",
      mainFormat: "module",
      output: outPath,
      disableExperimentalSEAWarning: true,
    }),
  );

  execFileSync(process.execPath, ["--build-sea", configPath], {
    cwd: staging,
    stdio: "inherit",
  });
} finally {
  await rm(staging, { recursive: true, force: true });
}

if (platform !== "win32") {
  await chmod(outPath, 0o755);
}
const size = (await stat(outPath)).size;
console.log(`Built ${outPath} (${(size / 1024 / 1024).toFixed(1)} MB) for ${platform}-${arch}`);
