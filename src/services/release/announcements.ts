import axios from 'axios'
import { mkdir, readFile, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { getVapecodeReleaseTags } from './autoUpdater.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/settings/config.js'
import { getClaudeConfigHomeDir } from '../../utils/settings/envUtils.js'
import { toError } from '../../utils/telemetry/errors.js'
import { logError } from '../../utils/telemetry/log.js'
import { isEssentialTrafficOnly } from '../../utils/settings/privacyLevel.js'
import { gt, gte, lte } from '../../utils/semver.js'

/**
 * Global announcement system.
 *
 * Announcements live in `fetches/announce.fetches` in the Vapecode repo and
 * are fetched at startup, mirroring the CHANGELOG flow in releaseNotes.ts:
 * the client renders from its local cache (no network on the render path,
 * so the UI never freezes) and refreshes in the background when the cache
 * is stale (this module's TTL applies; 0 = always refresh-check).
 *
 * File format (plain text, one announcement per block):
 *
 *   @announce <id>
 *     @from 2026-12-22        first date shown (YYYY-MM-DD, inclusive)
 *     @until 2027-01-05       last date shown (YYYY-MM-DD, inclusive)
 *     @min-version 0.5.4      show only when client version >= this
 *     @max-version 0.5.x      show only when client version <= this ("0.5.x" = any 0.5.*)
 *     @priority 10            higher shows first (default 0)
 *     @color warning          theme color for the title (claude|success|error|warning|inactive)
 *     @max-shows 3            stop after N startups (default 3)
 *     @once                   show only on the first matching startup
 *     title: ...
 *     body lines...
 *
 * Body styling tags: [claude] [success] [error] [warning] [inactive]
 * [dim] [bold] [red] [green] [yellow] [blue] [magenta] [cyan], closed by [/].
 * Lines starting with # are comments. Blank line ends a block.
 */

export const ANNOUNCE_URL =
  process.env.VAPECODE_ANNOUNCE_URL ||
  'https://raw.githubusercontent.com/bayusetiawan42/vapecode/main/fetches/announce.fetches'

const ANNOUNCE_TTL_MS = (() => {
  const raw = process.env.VAPECODE_ANNOUNCE_TTL_MS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 0 ? n : 6 * 60 * 60 * 1000 // 6h
})()

const DEFAULT_MAX_SHOWS = 3
const MAX_ANNOUNCEMENTS_SHOWN = 3
/**
 * Max announcements rendered under the logo per launch; mirrors upstream's
 * one-promo-per-session cap (2.1.179) adapted to the announcements slot.
 * Overflow past this cap is reported via `hiddenAnnouncementsCount` and
 * rendered as an "N more notices hidden" line (upstream 2.1.277 wording).
 */
export const MAX_ANNOUNCEMENTS_RENDERED = 1

export type Announcement = {
  id: string
  from?: string
  until?: string
  minVersion?: string
  maxVersion?: string
  priority: number
  color?: string
  maxShows: number
  once: boolean
  title?: string
  /** Raw body lines (styling tags resolved at render time). */
  body: string[]
}

const THEME_COLORS = new Set([
  'claude',
  'success',
  'error',
  'warning',
  'inactive',
])

const STYLE_TAGS = new Set([
  'claude',
  'success',
  'error',
  'warning',
  'inactive',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'dim',
  'bold',
])

// --- Parsing ---------------------------------------------------------------

function parseBool(value: string | undefined): boolean {
  return value === 'true' || value === '1' || value === 'yes'
}

function parseMaxVersion(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const v = raw.trim().replace(/^v/i, '')
  // "0.5.x" / "0.5.*" means "any 0.5.*" — express as a <= bound just below 0.6.0
  const m = v.match(/^(\d+)\.(\d+)\.[xX*]$/)
  if (m) {
    return `${m[1]}.${Number(m[2]) + 1}.0-0`
  }
  return v
}

/**
 * Parse the plain-text announce.fetches format into announcements.
 * Malformed blocks (missing @announce id) are skipped, never thrown.
 */
export function parseAnnouncements(content: string): Announcement[] {
  if (!content) return []
  const out: Announcement[] = []
  let current: Announcement | null = null
  let inBody = false

  const flush = () => {
    if (current && current.id) {
      current.body = current.body.filter(l => l.length > 0)
      if (current.body.length > 0 || current.title) {
        out.push(current)
      }
    }
    current = null
    inBody = false
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('#')) continue

    const meta = line.match(/^@([a-z-]+)(?:\s+(.*))?$/i)
    if (meta && (meta[1] === 'announce' || current)) {
      const key = meta[1]!.toLowerCase()
      const value = (meta[2] ?? '').trim()
      if (key === 'announce') {
        flush()
        current = {
          id: value.split(/\s+/)[0] ?? '',
          priority: 0,
          maxShows: DEFAULT_MAX_SHOWS,
          once: false,
          body: [],
        }
        continue
      }
      if (!current) continue
      switch (key) {
        case 'from':
          current.from = value
          break
        case 'until':
          current.until = value
          break
        case 'min-version':
          current.minVersion = value.replace(/^v/i, '')
          break
        case 'max-version':
          current.maxVersion = parseMaxVersion(value)
          break
        case 'priority': {
          const n = Number(value)
          current.priority = Number.isFinite(n) ? n : 0
          break
        }
        case 'color':
          if (THEME_COLORS.has(value.toLowerCase())) {
            current.color = value.toLowerCase()
          }
          break
        case 'max-shows': {
          const n = Number(value)
          current.maxShows = Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_SHOWS
          break
        }
        case 'once':
          current.once = parseBool(value) || value === ''
          break
        default:
          // Unknown directives are ignored for forward compatibility.
          break
      }
      continue
    }

    if (!current) continue
    if (line === '') {
      flush()
      continue
    }
    if (!inBody && /^title\s*:/i.test(line)) {
      current.title = line.replace(/^title\s*:\s*/i, '').trim()
      inBody = true
      continue
    }
    inBody = true
    current.body.push(line)
  }
  flush()
  return out
}

// --- Selection --------------------------------------------------------------

function dateNowLocal(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export type AnnouncementSeenState = Record<string, { count: number; lastShownAt?: number }>

/**
 * Filter announcements for this client/today, sorted by priority desc
 * (then file order), capped. Pure: pass `today`/`version` for tests.
 */
export function selectAnnouncements(
  all: Announcement[],
  opts: {
    version?: string
    today?: string
    seen?: AnnouncementSeenState
  } = {},
): Announcement[] {
  const version = opts.version ?? MACRO.VERSION
  const today = opts.today ?? dateNowLocal()
  const seen = opts.seen ?? {}
  return all
    .filter(a => {
      if (a.from && today < a.from) return false
      if (a.until && today > a.until) return false
      if (a.minVersion && !gte(version, a.minVersion)) return false
      if (a.maxVersion && !lte(version, a.maxVersion)) return false
      const entry = seen[a.id]
      const count = entry?.count ?? 0
      if (a.once && count > 0) return false
      if (count >= a.maxShows) return false
      return true
    })
    .sort((a, b) => b.priority - a.priority)
    .slice(0, MAX_ANNOUNCEMENTS_SHOWN)
}

/**
 * How many selected announcements the under-logo slot hides behind the
 * overflow line. `selected` is `selectAnnouncements` output (priority
 * order); only the top `MAX_ANNOUNCEMENTS_RENDERED` render. Pure.
 */
export function hiddenAnnouncementsCount(selected: Announcement[]): number {
  return Math.max(0, selected.length - MAX_ANNOUNCEMENTS_RENDERED)
}

/** Overflow line text under the logo (upstream 2.1.277 wording). */
export function announcementsOverflowLine(hidden: number): string {
  return hidden > 0 ? `${hidden} more notice${hidden === 1 ? '' : 's'} hidden` : ''
}

// --- Cache + fetch (mirrors releaseNotes.ts) --------------------------------

function getAnnounceCachePath(): string {
  return join(getClaudeConfigHomeDir(), 'cache', 'vapecode-announce.fetches')
}

let announceMemoryCache: string | null = null

/** @internal exported for tests */
export function _resetAnnouncementsCacheForTesting(): void {
  announceMemoryCache = null
}

export async function getStoredAnnouncementsContent(): Promise<string> {
  if (announceMemoryCache !== null) return announceMemoryCache
  try {
    const content = await readFile(getAnnounceCachePath(), 'utf-8')
    announceMemoryCache = content
    return content
  } catch {
    announceMemoryCache = ''
    return ''
  }
}

/** Sync accessor for render paths (populated by ensureAnnouncementsLoaded). */
export function getStoredAnnouncementsFromMemory(): string {
  return announceMemoryCache ?? ''
}

export async function fetchAndStoreAnnouncements(): Promise<void> {
  if (getIsNonInteractiveSession()) return
  if (isEssentialTrafficOnly()) return
  const response = await axios.get(ANNOUNCE_URL, { timeout: 8000 })
  if (response.status !== 200) return
  const content = typeof response.data === 'string' ? response.data : String(response.data ?? '')
  if (!content || content === announceMemoryCache) return
  const cachePath = getAnnounceCachePath()
  await mkdir(dirname(cachePath), { recursive: true })
  await writeFile(cachePath, content, { encoding: 'utf-8' })
  announceMemoryCache = content
  saveGlobalConfig(current => ({ ...current, announceLastFetched: Date.now() }))
}

/**
 * Startup entry point (called from setup.ts next to checkForReleaseNotes):
 * awaits only the local cache read so render is instant and the UI never
 * freezes on the network; the refresh itself is fire-and-forget when stale.
 */
export async function ensureAnnouncementsLoaded(): Promise<void> {
  const cached = await getStoredAnnouncementsContent()
  const lastFetched = getGlobalConfig().announceLastFetched ?? 0
  if (!cached || Date.now() - lastFetched > ANNOUNCE_TTL_MS) {
    fetchAndStoreAnnouncements().catch(error => logError(toError(error)))
  }
}

// --- Seen tracking ------------------------------------------------------------

export function getAnnouncementsSeenSync(): AnnouncementSeenState {
  try {
    return getGlobalConfig().announcementsSeen ?? {}
  } catch {
    return {}
  }
}

/** Record one impression for each shown announcement (LogoV2 mount). */
export function markAnnouncementsShown(ids: string[]): void {
  if (ids.length === 0) return
  try {
    saveGlobalConfig(current => {
      const seen: AnnouncementSeenState = { ...(current.announcementsSeen ?? {}) }
      const now = Date.now()
      for (const id of ids) {
        const prev = seen[id]
        seen[id] = { count: (prev?.count ?? 0) + 1, lastShownAt: now }
      }
      return { ...current, announcementsSeen: seen }
    })
  } catch (error) {
    logError(toError(error))
  }
}

// --- New-version announcement -------------------------------------------------

/**
 * If a newer Vapecode release exists, return a synthetic announcement for
 * it. Checks the latest GitHub release tag (same probe /doctor uses).
 * Returns null when up to date, offline, or traffic is restricted.
 */
export async function getNewVersionAnnouncement(
  currentVersion: string = MACRO.VERSION,
): Promise<Announcement | null> {
  if (getIsNonInteractiveSession() || isEssentialTrafficOnly()) return null
  try {
    const { latest } = await getVapecodeReleaseTags()
    if (!latest) return null
    const latestClean = latest.replace(/^v/i, '')
    if (!gt(latestClean, currentVersion)) return null
    return {
      id: `new-version-${latestClean}`,
      priority: 100,
      color: 'claude',
      maxShows: 3,
      once: false,
      title: `Vapecode v${latestClean} is available`,
      body: [
        `You're on v${currentVersion.replace(/^v/i, '')} — run [success]vapecode update[/] to upgrade.`,
      ],
    }
  } catch (error) {
    logError(toError(error))
    return null
  }
}

/** Sync parity check with getNewVersionAnnouncement (for render/tests). */
export function isNewVersionAnnouncement(a: Announcement | null): boolean {
  return !!a && a.id.startsWith('new-version-')
}

// Re-exported for the announcements component / tests.
export { STYLE_TAGS }
