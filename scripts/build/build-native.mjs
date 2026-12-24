// Builds a native single-file Vapecode executable by compiling the standalone
// bundle with `bun build --compile`.
//
// Usage:
//   bun scripts/build/build-native.mjs [--target bun-darwin-arm64] [--out path]
//
// Without arguments this preserves the historical local behavior: build for
// the host platform into dist/vapecode (or dist/vapecode.exe on Windows),
// chmod on POSIX, and ad-hoc/identity codesign when running on macOS.
//
// With --target, Bun cross-compiles to the requested OS/arch from any host
// (linux, darwin, windows; x64/arm64). The output path defaults under
// dist/cross/<target>/ using the asset-style executable name. Host-only
// follow-up steps (chmod semantics for the host OS and macOS codesign) are
// skipped when the target OS differs from the host OS.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This script lives in scripts/build/, so two levels up is the repo root.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const platform = process.platform;
const arch = process.arch;

function argValue(name) {
  // Accept both `--name value` and `--name=value` (the workflow and shell
  // callers use both spellings; missing either silently fell back to the
  // host build in an earlier iteration).
  const eqPrefix = `${name}=`;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(eqPrefix)) return arg.slice(eqPrefix.length);
  }
  const index = process.argv.indexOf(name);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
}

const explicitTarget = argValue("--target");
const explicitOut = argValue("--out");
const targetParts = explicitTarget ? explicitTarget.split("-") : [];
const targetOsToken = targetParts[1];
const targetArchToken = targetParts[2];
const hostOsToken = platform === "win32" ? "windows" : platform;
const isCrossOs = Boolean(explicitTarget && targetOsToken && targetOsToken !== hostOsToken);
// Bun accepts both arm64 and aarch64 spellings in logs; normalize for checks.
const targetArch = targetArchToken === "aarch64" ? "arm64" : targetArchToken;

const exeName = platform === "win32" ? "vapecode.exe" : "vapecode";
const bundlePath = resolve(root, "dist/vapecode.mjs");
const defaultOutPath = explicitTarget
  ? resolve(
      root,
      "dist",
      "cross",
      explicitTarget,
      targetOsToken === "windows" ? "vapecode.exe" : "vapecode",
    )
  : resolve(root, "dist", exeName);
const outPath = explicitOut ? resolve(root, explicitOut) : defaultOutPath;

await mkdir(dirname(outPath), { recursive: true });

try {
  await stat(bundlePath);
} catch {
  execFileSync(process.execPath, [resolve(root, "scripts/build/build-standalone.mjs"), "--out", "dist/vapecode.mjs"], {
    stdio: "inherit",
    cwd: root,
  });
}

const buildArgs = ["build", bundlePath, "--compile", "--outfile", outPath];
if (explicitTarget) buildArgs.push(`--target=${explicitTarget}`);
execFileSync(process.execPath, buildArgs, {
  stdio: "inherit",
  cwd: root,
});

// chmod is meaningful for POSIX outputs. Windows-target binaries must not be
// chmodded from a Unix host in a way that surprises downstream staging, and
// a Windows host cannot chmod. Only apply it for non-Windows targets run on
// a POSIX host.
if (platform !== "win32" && targetOsToken !== "windows") {
  await chmod(outPath, 0o755);
}

if (platform === "darwin" && targetOsToken !== "windows") {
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
const builtFor = explicitTarget
  ? `${targetOsToken ?? hostOsToken}-${targetArch ?? arch} (target=${explicitTarget}${isCrossOs ? ", cross-compile" : ""})`
  : `${platform}-${arch}`;
console.log(`Built ${outPath} (${(size / 1024 / 1024).toFixed(1)} MB) for ${builtFor} [${basename(outPath)}]`);
