import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Shared pid-file lock for cross-process OpenHop state files.
 *
 * One implementation for every lock site (broker startup lock, burned-ledger
 * writes): exclusive create, pid payload, stale-lock reclamation when the
 * holder pid is dead (or the file is unparseable and old), and owner-checked
 * release so a process never deletes another holder's lock.
 *
 * Non-blocking by design: returns undefined immediately when a live peer
 * holds the lock. Callers decide whether to skip the protected write
 * (ledger saves) or fail the operation (broker startup).
 */

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === 'EPERM'
  }
}

function readLockPid(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, 'utf8').trim())
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

const STALE_UNPARSEABLE_MS = 30_000

/**
 * Try to take the lock at `path`. On success returns an idempotent release
 * function; on contention with a live holder returns undefined.
 */
export function tryAcquirePidFileLock(path: string): (() => void) | undefined {
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {
    return undefined
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx')
      try {
        writeFileSync(fd, String(process.pid))
      } finally {
        closeSync(fd)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        try {
          // Only remove the lock this process created.
          if (readLockPid(path) === process.pid) unlinkSync(path)
        } catch {
          // Already removed.
        }
      }
    } catch (error: any) {
      if (error?.code !== 'EEXIST') return undefined
      const holderPid = readLockPid(path)
      if (holderPid !== undefined && isPidAlive(holderPid)) return undefined
      // Stale lock: dead holder, or unparseable payload left behind long ago.
      try {
        if (
          holderPid === undefined &&
          Date.now() - statSync(path).mtimeMs < STALE_UNPARSEABLE_MS
        ) {
          return undefined
        }
        unlinkSync(path)
      } catch {
        // Lost the cleanup race; the retry decides.
      }
    }
  }
  return undefined
}
