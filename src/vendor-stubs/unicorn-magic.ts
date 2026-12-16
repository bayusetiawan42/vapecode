// Compatibility shim for unicorn-magic 0.3.x, whose package exports only
// declare the "import" condition. tsx's CJS require hook can still request it
// when a lazily required source module pulls in execa/npm-run-path.
import { execFile as execFileCallback, execFileSync as execFileSyncOriginal } from 'node:child_process'
import { parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileOriginal = promisify(execFileCallback)
const TEN_MEGABYTES_IN_BYTES = 10 * 1024 * 1024

export function toPath(urlOrPath: string | URL): string {
  return urlOrPath instanceof URL ? fileURLToPath(urlOrPath) : urlOrPath
}

export function rootDirectory(pathInput: string | URL): string {
  return parse(toPath(pathInput)).root
}

export function* traversePathUp(startPath: string | URL): Generator<string> {
  let currentPath = toPath(startPath)
  while (true) {
    yield currentPath
    const parent = getParent(currentPath)
    if (parent === currentPath) return
    currentPath = parent
  }
}

function getParent(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (index <= 0) return normalized
  return normalized.slice(0, index)
}

export async function execFile(
  file: string,
  arguments_: readonly string[] = [],
  options: Record<string, unknown> = {},
): Promise<{ stdout: string; stderr: string }> {
  return execFileOriginal(file, arguments_, {
    maxBuffer: TEN_MEGABYTES_IN_BYTES,
    ...options,
  }) as Promise<{ stdout: string; stderr: string }>
}

export function execFileSync(
  file: string,
  arguments_: readonly string[] = [],
  options: Record<string, unknown> = {},
): string {
  return execFileSyncOriginal(file, arguments_, {
    maxBuffer: TEN_MEGABYTES_IN_BYTES,
    encoding: 'utf8',
    stdio: 'pipe',
    ...options,
  }) as string
}

export async function delay({
  seconds,
  milliseconds,
}: { seconds?: number; milliseconds?: number } = {}): Promise<void> {
  const duration =
    typeof seconds === 'number'
      ? seconds * 1000
      : typeof milliseconds === 'number'
        ? milliseconds
        : (() => {
            throw new TypeError('Expected seconds or milliseconds')
          })()
  return new Promise((resolve) => setTimeout(resolve, duration))
}
