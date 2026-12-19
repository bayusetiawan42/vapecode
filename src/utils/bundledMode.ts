/**
 * Detects if the current runtime is Bun.
 * Returns true when:
 * - Running a JS file via the `bun` command
 * - Running a Bun-compiled standalone executable
 */
export function isRunningWithBun(): boolean {
  // https://bun.com/guides/util/detect-bun
  return process.versions.bun !== undefined
}

/**
 * Detects if running as a Bun-compiled standalone executable.
 *
 * Bun 1.5 compiled executables do not populate `Bun.embeddedFiles` (it is
 * empty), but they do expose the compile-time virtual file root (`$bunfs`),
 * e.g. `Bun.main = "B:/~BUN/root/..."`, `import.meta.url =
 * "file:///B:/%7EBUN/root/..."`, `process.argv[1] = "B:/~BUN/root/..."`.
 * Source runs via `bun script.ts` use regular filesystem paths.
 */
export function isInBundledMode(): boolean {
  if (typeof Bun === 'undefined') return false
  if (Array.isArray(Bun.embeddedFiles) && Bun.embeddedFiles.length > 0) {
    return true
  }
  const candidates: Array<string | undefined> = []
  try {
    candidates.push(typeof Bun.main === 'string' ? Bun.main : undefined)
  } catch {
    // Bun.main unavailable
  }
  try {
    candidates.push(import.meta.url)
  } catch {
    // import.meta.url unavailable
  }
  candidates.push(process.argv?.[1])
  for (const candidate of candidates) {
    if (!candidate) continue
    let value = candidate
    try {
      if (/^file:\/\//i.test(value)) {
        value = decodeURIComponent(new URL(value).pathname)
      } else if (/%7ebun/i.test(value)) {
        value = decodeURIComponent(value)
      }
    } catch {
      // Keep raw value; string check below still catches literal markers.
    }
    const normalized = value.replace(/\\/g, '/').toLowerCase()
    if (
      normalized.includes('/~bun/') ||
      normalized.includes('~bun/') ||
      normalized.startsWith('$bunfs/') ||
      normalized.includes('/$bunfs/')
    ) {
      return true
    }
  }
  return false
}
