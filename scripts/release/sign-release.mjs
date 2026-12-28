import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Ed25519 detached signature tool for release manifests.
//   bun scripts/release/sign-release.mjs sign <dir>
//     RELEASE_SIGNING_KEY=<PKCS8 PEM or base64 PEM> -> writes <dir>/SHA256SUMS.sig
//   bun scripts/release/sign-release.mjs verify <dir>
//     VAPECODE_RELEASE_PUBLIC_KEY_PEM / VAPECODE_RELEASE_PUBLIC_KEY_FILE -> exit 0/1

function normalize(value) {
  const trimmed = String(value ?? "").trim().replace(/\\n/g, "\n");
  if (trimmed.includes("-----BEGIN")) return trimmed;
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  if (decoded.includes("-----BEGIN")) return decoded;
  return trimmed;
}

const [command, dirArg] = process.argv.slice(2);
if (!command || !dirArg) {
  console.error("Usage: sign-release.mjs sign|verify <dir>");
  process.exit(1);
}

const dir = resolve(dirArg);
const sumsPath = join(dir, "SHA256SUMS");
const sigPath = join(dir, "SHA256SUMS.sig");
if (!existsSync(sumsPath)) {
  console.error(`SHA256SUMS not found in ${dir}`);
  process.exit(1);
}
const data = readFileSync(sumsPath);

if (command === "sign") {
  const raw = process.env.RELEASE_SIGNING_KEY || process.env.VAPECODE_RELEASE_SIGNING_KEY;
  if (!raw) {
    console.error("RELEASE_SIGNING_KEY is not set");
    process.exit(1);
  }
  try {
    const key = createPrivateKey(normalize(raw));
    const signature = sign(null, data, key).toString("base64");
    writeFileSync(sigPath, `${signature}\n`, "utf8");
    console.log(`signed ${sigPath}`);
  } catch (error) {
    console.error(`signing failed: ${error?.message ?? error}`);
    process.exit(1);
  }
} else if (command === "verify") {
  if (!existsSync(sigPath)) {
    console.error(`SHA256SUMS.sig not found in ${dir}`);
    process.exit(1);
  }
  const keys = [];
  if (process.env.VAPECODE_RELEASE_PUBLIC_KEY_PEM) keys.push(process.env.VAPECODE_RELEASE_PUBLIC_KEY_PEM);
  const file = process.env.VAPECODE_RELEASE_PUBLIC_KEY_FILE;
  if (file && existsSync(file)) keys.push(readFileSync(file, "utf8"));
  if (keys.length === 0) {
    console.error("no public key configured (VAPECODE_RELEASE_PUBLIC_KEY_PEM / _FILE)");
    process.exit(1);
  }
  const signature = Buffer.from(readFileSync(sigPath, "utf8").trim(), "base64");
  const ok = keys.some((raw) => {
    try {
      return verify(null, data, createPublicKey(normalize(raw)), signature);
    } catch {
      return false;
    }
  });
  if (!ok) {
    console.error("SHA256SUMS signature verification failed");
    process.exit(1);
  }
  console.log("SHA256SUMS signature OK");
} else {
  console.error(`unknown command: ${command}`);
  process.exit(1);
}
