/**
 * Minimal client for https://temp.tf — a free temporary inbox service using
 * plus aliases on real provider mailboxes (Gmail, Outlook, Hotmail) and a
 * dedicated edu domain. No account or API key is needed.
 *
 * Wire API (observed from the site bundle):
 *   GET  /api/account?providers=<ids>&dot=0|1&plus=0|1  -> { email } (null when pool is empty)
 *   POST /api/check  { email, wait: false }             -> { data: Message[], totalReceived }
 *   GET  /api/attachment?...
 *
 * Provider ids are `gmail`, `outlook`, `hotmail` and `high.edu.pl` (not the
 * full domain). Gmail/Outlook/Hotmail require plus or dot enabled.
 */

export type TempTfProvider = 'gmail' | 'outlook' | 'hotmail' | 'high.edu.pl'

export interface TempTfMessage {
  subject: string
  from?: string
  date?: string
  body?: string
  [key: string]: unknown
}

export interface TempTfClientOptions {
  baseUrl?: string
  provider?: TempTfProvider
  plus?: boolean
  dot?: boolean
  fetchImpl?: typeof fetch
  userAgent?: string
  signal?: AbortSignal
}

export interface TempTfCodeMatch {
  code: string
  subject: string
  message: TempTfMessage
}

const DEFAULT_BASE_URL = 'https://temp.tf'
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

interface AccountResponse {
  email?: string | null
  error?: string
}

interface InboxResponse {
  data?: TempTfMessage[]
  error?: string
}

function baseUrl(options: TempTfClientOptions): string {
  return (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
}

function headers(options: TempTfClientOptions, extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: 'application/json',
    'User-Agent': options.userAgent ?? DEFAULT_USER_AGENT,
    ...extra,
  }
}

function fetchImpl(options: TempTfClientOptions): typeof fetch {
  return options.fetchImpl ?? fetch
}

/** Create a fresh disposable address. Throws when the pool returns null. */
export async function getNewAddress(options: TempTfClientOptions = {}): Promise<string> {
  const provider = options.provider ?? 'gmail'
  const plus = options.plus ?? true
  const dot = options.dot ?? false
  const query = new URLSearchParams({
    providers: provider,
    dot: dot ? '1' : '0',
    plus: plus ? '1' : '0',
  }).toString()
  const res = await fetchImpl(options)(`${baseUrl(options)}/api/account?${query}`, {
    headers: headers(options),
    signal: options.signal,
  })
  const json = (await res.json().catch(() => ({}))) as AccountResponse
  if (!res.ok || typeof json.email !== 'string' || !json.email.trim()) {
    throw new Error(json.error || `temp.tf did not return an address (HTTP ${res.status})`)
  }
  return json.email.trim().toLowerCase()
}

/** Fetch the current inbox contents for an address. */
export async function getAddressInbox(
  email: string,
  options: TempTfClientOptions = {},
): Promise<TempTfMessage[]> {
  const res = await fetchImpl(options)(`${baseUrl(options)}/api/check`, {
    method: 'POST',
    headers: headers(options, {
      'Content-Type': 'application/json',
      Origin: baseUrl(options),
      Referer: `${baseUrl(options)}/`,
    }),
    body: JSON.stringify({ email, wait: false }),
    signal: options.signal,
  })
  const json = (await res.json().catch(() => ({}))) as InboxResponse
  if (!res.ok) {
    throw new Error(json.error || `temp.tf inbox check failed (HTTP ${res.status})`)
  }
  return Array.isArray(json.data) ? json.data : []
}

/** Alias kept for the natural reading order: create an address, then read its inbox. */
export const readAddressInbox = getAddressInbox

export interface LatestCodeOptions extends TempTfClientOptions {
  /** Only accept messages at or after this ISO timestamp (avoids stale mails). */
  since?: string
  /** Subject filter; default matches Freebuff sign-in mails. */
  subjectPattern?: RegExp
  /** How many digits the code has; default 6. */
  codeLength?: number
}

/**
 * Find the newest inbox message whose subject contains a sign-in code.
 * Default pattern matches "123456 is your Freebuff code".
 */
export async function getLatestCode(
  email: string,
  options: LatestCodeOptions = {},
): Promise<TempTfCodeMatch | null> {
  const messages = await getAddressInbox(email, options)
  const subjectPattern = options.subjectPattern ?? /is your Freebuff code/i
  const codePattern = new RegExp(`\\b(\\d{${options.codeLength ?? 6}})\\b`)
  const sorted = [...messages].sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
  for (const message of sorted) {
    const subject = String(message.subject ?? '')
    if (options.since && message.date && String(message.date) < options.since) continue
    if (!subjectPattern.test(subject)) continue
    const match = subject.match(codePattern)
    if (match) return { code: match[1]!, subject, message }
  }
  return null
}
