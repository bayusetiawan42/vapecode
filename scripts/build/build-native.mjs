// Builds a native single-file Vapecode executable for the current platform by
// compiling the standalone bundle with `bun build --compile`.
// Produces dist/vapecode on POSIX and dist/vapecode.exe on Windows.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This script lives in scripts/build/, so two levels up is the repo root.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const platform = process.platform;
const arch = process.arch;
const exeName = platform === "win32" ? "vapecode.exe" : "vapecode";
const bundlePath = resolve(root, "dist/vapecode.mjs");
const outPath = resolve(root, "dist", exeName);

await mkdir(resolve(root, "dist"), { recursive: true });

try {
  await stat(bundlePath);
} catch {
  execFileSync(process.execPath, [resolve(root, "scripts/build/build-standalone.mjs"), "--out", "dist/vapecode.mjs"], {
    stdio: "inherit",
    cwd: root,
  });
}

execFileSync(process.execPath, ["build", bundlePath, "--compile", "--outfile", outPath], {
  stdio: "inherit",
  cwd: root,
});

if (platform !== "win32") {
  await chmod(outPath, 0o755);
}

if (platform === "darwin") {
  const identity = process.env.VAPECODE_MACOS_SIGN_IDENTITY;
  const args =
    identity && identity.length > 0
      ? ["--force", "--timestamp", "--options", "runtime", "--sign", identity, outPath]
      : ["--force", "--sign", "-", outPath];
  try {
    execFileSync("codesign", args, { stdio: "inherit" });
  } catch (error) {
    console.warn(`Warning: codesign failed for ${outPath}: ${error.message}`);
  }
}

const size = (await stat(outPath)).size;
console.log(`Built ${outPath} (${(size / 1024 / 1024).toFixed(1)} MB) for ${platform}-${arch}`);
