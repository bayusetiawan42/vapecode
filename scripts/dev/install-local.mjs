// Install a LOCALLY BUILT Vapecode artifact over the global install — the
// offline twin of `vapecode install` (src/services/release/install.ts).
// No network, no checksum dance: it copies what `bun run build:native` /
// `build:standalone` just produced into the same locations the online
// installer uses, and writes the same launchers.
//
// Usage:
//   bun run install:native    # dist/vapecode[.exe]  -> install dir
//   bun run install:sea       # dist/vapecode.mjs    -> install dir (Bun launcher)
//
// Flags:
//   --build          build first (native: bundle+compile; sea: bundle)
//   --src <path>     artifact source (default: dist/… for the method)
//   --method native|sea   (default from argv[2]: "native" | "sea")
//
// Env (same knobs as the online installer):
//   VAPECODE_INSTALL_DIR   install root (win: %LOCALAPPDATA%\vapecode, else ~/.vapecode)
//   VAPECODE_BIN_DIR       launcher dir (win: <install>\bin, else ~/.local/bin);
//                          setting it also skips PATH modification
//   VAPECODE_BUN_BIN       Bun used by the sea launcher/probe (else `bun` on PATH)
//   VAPECODE_SKIP_PATH=1   never touch PATH / shell rc files
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const isWindows = process.platform === "win32";
const exeExt = isWindows ? ".exe" : "";

function argValue(name) {
  const eq = `${name}=`;
  for (const a of process.argv.slice(2)) if (a.startsWith(eq)) return a.slice(eq.length);
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}
const hasFlag = (name) => process.argv.includes(name);
const methodArg = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : argValue("--method");
const method = methodArg === "sea" || methodArg === "bundle" ? "sea" : "native";
const buildFirst = hasFlag("--build");
const srcOverride = argValue("--src");

const installRoot =
  process.env.VAPECODE_INSTALL_DIR ||
  (isWindows && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "vapecode")
    : join(homedir(), ".vapecode"));
const binDir = process.env.VAPECODE_BIN_DIR || (isWindows ? join(installRoot, "bin") : join(homedir(), ".local", "bin"));
const customDirs = Boolean(process.env.VAPECODE_BIN_DIR || process.env.VAPECODE_INSTALL_DIR);

function defaultSrc() {
  return method === "native"
    ? resolve(root, "dist", `vapecode${exeExt}`)
    : resolve(root, "dist", "vapecode.mjs");
}

async function pathExists(p) {
  return !!(await stat(p).catch(() => undefined));
}

function run(cmd, args) {
  // Probe from the home dir, never the repo: Bun auto-loads $cwd/bunfig.toml,
  // whose preload can override the artifact's MACRO (see src/macro.ts) and
  // make the version probe lie about what is actually being installed.
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, windowsHide: true, cwd: homedir() });
  return r.status === 0 ? (r.stdout || "").trim().split(/\r?\n/)[0]?.trim() : undefined;
}

// Same swap dance as install.ts replaceFile: a running vapecode.exe holds
// its file on Windows, but it may be renamed away first.
async function replaceWith(src, dest) {
  try {
    await rename(src, dest);
    return;
  } catch {
    // fall through to swap
  }
  const old = `${dest}.old`;
  await rm(old, { force: true }).catch(() => {});
  try {
    await rename(dest, old);
    await rename(src, dest);
  } catch (e) {
    await rm(src, { force: true }).catch(() => {});
    throw e;
  }
  await rm(old, { force: true }).catch(() => {});
}

function launcherTargets(targetPath, useBun) {
  const target = useBun ? `bun "${targetPath}"` : `"${targetPath}"`;
  const shTarget = isWindows ? target.replace(/\\/g, "/") : target;
  return { cmdTarget: target, shTarget };
}

async function writeLaunchers(targetPath, useBun) {
  const { cmdTarget, shTarget } = launcherTargets(targetPath, useBun);
  const shLine = `#!/bin/sh\nexec ${shTarget} "$@"\n`;
  if (!isWindows) {
    const launcher = join(binDir, "vapecode");
    await writeFile(launcher, shLine, "utf8");
    await chmod(launcher, 0o755).catch(() => {});
    return launcher;
  }
  const launcher = join(binDir, "vapecode.cmd");
  await writeFile(launcher, `@echo off\r\n${cmdTarget} %*\r\n`, "utf8");
  const shLauncher = join(binDir, "vapecode");
  await writeFile(shLauncher, shLine, "utf8");
  await chmod(shLauncher, 0o755).catch(() => {});
  return launcher;
}

function dirOnPath(dir) {
  const norm = (p) => (isWindows ? p.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "") : p.replace(/\/+$/, ""));
  const wanted = norm(dir);
  return (process.env.PATH || "").split(delimiter).some((e) => e && norm(e) === wanted);
}

async function ensurePath(messages) {
  if (process.env.VAPECODE_SKIP_PATH || customDirs || dirOnPath(binDir)) {
    if (!dirOnPath(binDir)) messages.push(`Add ${binDir} to your PATH to run "vapecode" from anywhere.`);
    return;
  }
  if (isWindows) {
    const escaped = binDir.replace(/'/g, "''");
    const script = `$d='${escaped}'; $p=[Environment]::GetEnvironmentVariable('Path','User'); if (-not $p) { $p='' }; if (($p -split ';') -notcontains $d) { $n = if ($p) { "$p;$d" } else { $d }; [Environment]::SetEnvironmentVariable('Path', $n, 'User'); Write-Output 'added' }`;
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        timeout: 20_000,
        windowsHide: true,
        stdio: "pipe",
      });
      messages.push(`Added ${binDir} to your user PATH (restart your terminal to pick it up).`);
    } catch {
      messages.push(`Add ${binDir} to your PATH to run "vapecode" from anywhere.`);
    }
    return;
  }
  messages.push(`Add ${binDir} to your PATH to run "vapecode" from anywhere.`);
}

async function main() {
  if (buildFirst) {
    const script = method === "native" ? "scripts/build/build-native.mjs" : "scripts/build/build-standalone.mjs";
    console.log(`Building (${method})…`);
    execFileSync(process.execPath, [resolve(root, script)], { stdio: "inherit", cwd: root });
  }

  const src = srcOverride ? resolve(root, srcOverride) : defaultSrc();
  if (!(await pathExists(src))) {
    console.error(`Local artifact not found: ${src}`);
    console.error(
      method === "native"
        ? "Build it first: bun run build:native  (or pass --build)"
        : "Build it first: bun run build:standalone  (or pass --build)",
    );
    process.exit(1);
  }

  const destName = method === "native" ? `vapecode${exeExt}` : "vapecode.mjs";
  const dest = join(installRoot, destName);
  const staged = join(installRoot, method === "native" ? `vapecode-new${exeExt}` : "vapecode-new.mjs");
  await mkdir(installRoot, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await copyFile(src, staged);
  if (method === "native" && !isWindows) await chmod(staged, 0o755).catch(() => {});

  const bunBin = process.env.VAPECODE_BUN_BIN && existsSync(process.env.VAPECODE_BUN_BIN) ? process.env.VAPECODE_BUN_BIN : "bun";
  const version =
    method === "native" ? run(staged, ["--version"]) : run(bunBin, [staged, "--version"]);
  if (!version) {
    console.error(`${staged} failed to run (--version). Refusing to install a broken artifact.`);
    await rm(staged, { force: true }).catch(() => {});
    process.exit(1);
  }

  await replaceWith(staged, dest);
  if (method === "native" && !isWindows) await chmod(dest, 0o755).catch(() => {});
  const launcher = await writeLaunchers(dest, method === "sea");
  const messages = [];
  await ensurePath(messages);

  console.log(`Installed ${method} build (${version})`);
  console.log(`  artifact: ${dest}`);
  console.log(`  launcher: ${launcher}`);
  for (const m of messages) console.log(`  ${m}`);
}

await main();
