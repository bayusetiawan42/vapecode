/**
 * Sync file-read path, extracted from file.ts.
 *
 * file.ts sits in the settings SCC via log.ts → types/logs.ts → types/message.ts →
 * Tool.ts → commands.ts → … Anything that needs readFileSync from file.ts
 * pulls in the whole chain. This leaf imports only fsOperations and debug,
 * both of which terminate in Node builtins.
 *
 * detectFileEncoding/detectLineEndings stay in file.ts — they call logError
 * (log.ts → SCC) on unexpected failures. The -ForResolvedPath/-ForString
 * helpers here are the pure parts; callers who need the logging wrappers
 * import from file.ts.
 */

import { logForDebugging } from '../telemetry/debug.js'
import { getFsImplementation, safeResolvePath } from './fsOperations.js'

export type LineEndingType = 'CRLF' | 'LF'

/**
 * Heuristic for UTF-16LE text without a BOM (upstream 2.1.348): ASCII-heavy
 * UTF-16LE has a NUL byte in every other position. Count NULs at odd indices
 * vs even indices over the first 4KB sample; a lopsided distribution means
 * the file is almost certainly UTF-16LE (or UTF-16BE when the even side
 * dominates). Returns null when the sample doesn't look like UTF-16 at all.
 */
export function sniffUtf16WithoutBom(
  buffer: Buffer,
  bytesRead: number,
): 'utf16le' | 'utf16be' | null {
  if (bytesRead < 4) return null
  const sample = Math.min(bytesRead, buffer.length)
  let nulEven = 0
  let nulOdd = 0
  let counted = 0
  for (let i = 0; i + 1 < sample; i += 2) {
    counted++
    if (buffer[i] === 0) nulEven++
    if (buffer[i + 1] === 0) nulOdd++
  }
  if (counted === 0) return null
  const nulTotal = nulEven + nulOdd
  if (nulTotal === 0) return null
  // Require at least ~30% of code units to carry a NUL on one side and a
  // clear (≥3:1) lopsidedness — plain UTF-8 text with stray NULs (binaries)
  // won't pass, and neither will balanced content.
  if (nulOdd >= counted * 0.3 && nulOdd >= nulEven * 3) return 'utf16le'
  if (nulEven >= counted * 0.3 && nulEven >= nulOdd * 3) return 'utf16be'
  return null
}

export function detectEncodingForResolvedPath(
  resolvedPath: string,
): BufferEncoding {
  const { buffer, bytesRead } = getFsImplementation().readSync(resolvedPath, {
    length: 4096,
  })

  // Empty files should default to utf8, not ascii
  // This fixes a bug where writing emojis/CJK to empty files caused corruption
  if (bytesRead === 0) {
    return 'utf8'
  }

  if (bytesRead >= 2) {
    if (buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf16le'
    if (buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf16be'
  }

  if (
    bytesRead >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    return 'utf8'
  }

  // UTF-16 without a BOM (upstream 2.1.348): NUL-density heuristic so Read
  // doesn't garble it as UTF-8. BufferEncoding has no 'utf16be', so BE files
  // are reported as utf16le here — callers that write back must refuse them
  // via refuseNonUtf8EditTarget below (Buffer.toString('utf16le') on BE
  // bytes garbles silently).
  const sniffed = sniffUtf16WithoutBom(buffer, bytesRead)
  if (sniffed === 'utf16le') return 'utf16le'

  // For non-empty files, default to utf8 since it's a superset of ascii
  // and handles all Unicode characters properly
  return 'utf8'
}

/**
 * Edit/Write guard (upstream 2.1.296/299 + 2.1.333): refuse to edit files
 * whose encoding we cannot round-trip without corruption instead of
 * silently converting them.
 *
 * Refuses:
 * - UTF-16LE with an odd byte count (decoding drops the last byte)
 * - UTF-16BE (no BufferEncoding; decoding as LE garbles every character)
 * - non-UTF-8 text that fails strict UTF-8 validation (Windows-1252,
 *   Shift-JIS, GBK, …) — decoding as UTF-8 replaces every non-ASCII char
 *   with U+FFFD and writing it back destroys the file.
 * - UTF-16LE *with* BOM is intentionally allowed: it round-trips through
 *   'utf16le' (2.1.296's "UTF-16LE-with-BOM" refusal was paired with Read
 *   garbling it; our Read path decodes it correctly, and Edit preserves the
 *   encoding — refusing it would break legitimate UTF-16LE files that
 *   vapecode already edits correctly).
 *
 * Returns a human-readable refusal reason, or null when editing is safe.
 */
export function refuseNonUtf8EditTarget(
  buffer: Buffer,
  encoding: BufferEncoding,
): string | null {
  if (encoding === 'utf16le') {
    if (buffer.length % 2 !== 0) {
      return 'This file is UTF-16LE with an odd byte count; editing it would drop the last byte. Convert it to UTF-8 first (e.g. with iconv), then edit.'
    }
    return null
  }
  if ((encoding as string) === 'utf16be') {
    return 'This file is UTF-16BE, which cannot be edited without corrupting it. Convert it to UTF-8 first (e.g. with iconv), then edit.'
  }
  // utf8: strict validation. Node's Buffer.toString('utf8') never throws —
  // it substitutes U+FFFD. TextDecoder with fatal:true is the strict check.
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return null
  } catch {
    return 'This file is not valid UTF-8 (it may be Windows-1252, Shift-JIS, GBK, or another legacy encoding); editing it here would corrupt every non-ASCII character. Convert it to UTF-8 first (e.g. with iconv), then edit.'
  }
}

export function detectLineEndingsForString(content: string): LineEndingType {
  let crlfCount = 0
  let lfCount = 0

  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      if (i > 0 && content[i - 1] === '\r') {
        crlfCount++
      } else {
        lfCount++
      }
    }
  }

  return crlfCount > lfCount ? 'CRLF' : 'LF'
}

/**
 * Like readFileSync but also returns the detected encoding and original line
 * ending style in one filesystem pass. Callers writing the file back (e.g.
 * FileEditTool) can reuse these instead of calling detectFileEncoding /
 * detectLineEndings separately, which would each redo safeResolvePath +
 * readSync(4KB).
 */
export function readFileSyncWithMetadata(filePath: string): {
  content: string
  encoding: BufferEncoding
  lineEndings: LineEndingType
} {
  const fs = getFsImplementation()
  const { resolvedPath, isSymlink } = safeResolvePath(fs, filePath)

  if (isSymlink) {
    logForDebugging(`Reading through symlink: ${filePath} -> ${resolvedPath}`)
  }

  const encoding = detectEncodingForResolvedPath(resolvedPath)
  const raw = fs.readFileSync(resolvedPath, { encoding })
  // Detect line endings from the raw head before CRLF normalization erases
  // the distinction. 4096 code units is ≥ detectLineEndings's 4096-byte
  // readSync sample (line endings are ASCII, so the unit mismatch is moot).
  const lineEndings = detectLineEndingsForString(raw.slice(0, 4096))
  return {
    content: raw.replaceAll('\r\n', '\n'),
    encoding,
    lineEndings,
  }
}

/**
 * Metadata read for edit/write paths: same as readFileSyncWithMetadata but
 * also returns the raw file bytes so callers can run refuseNonUtf8EditTarget
 * (upstream 2.1.296/299, 2.1.333) before decoding-and-writing-back.
 */
export function readFileSyncWithMetadataForEdit(filePath: string): {
  content: string
  encoding: BufferEncoding
  lineEndings: LineEndingType
  rawBuffer: Buffer
} {
  const fs = getFsImplementation()
  const { resolvedPath } = safeResolvePath(fs, filePath)
  const encoding = detectEncodingForResolvedPath(resolvedPath)
  const rawBuffer = fs.readFileSync(resolvedPath)
  const raw = rawBuffer.toString(encoding)
  const lineEndings = detectLineEndingsForString(raw.slice(0, 4096))
  return {
    content: raw.replaceAll('\r\n', '\n'),
    encoding,
    lineEndings,
    rawBuffer,
  }
}

export function readFileSync(filePath: string): string {
  return readFileSyncWithMetadata(filePath).content
}
