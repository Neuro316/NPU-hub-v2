// src/lib/ads/zoom.ts
// The Zoom API client for Choose Your Year Dec 15: Server-to-Server OAuth, the meeting, its registrants and the
// participant report of a past meeting. Plain fetch, no dependency.
//
// SECRETS: the credentials come from env ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET, read at call time.
// A token or a secret is never logged, never returned, never put in an error message. Errors carry an error NAME
// (ZOOM_NOT_CONFIGURED, ZOOM_TOKEN_401, ZOOM_HTTP_404, ...) and nothing else.
//
// The meeting id is never stored here: every caller passes hub_cyy.meeting_id read at run time, so the rehearsal can
// point at a test meeting.
//
// UNVERIFIED: written from Zoom's documented API as known, without calling Zoom. Every path and field name is in
// ZOOM below; the connection test on nonprod checks the ones marked unconfirmed in the report.

export const ZOOM = {
  /** OAuth token endpoint, grant_type account_credentials, HTTP Basic client_id:client_secret. */
  tokenUrl: 'https://zoom.us/oauth/token',
  grantType: 'account_credentials',
  apiBase: 'https://api.zoom.us/v2',
  /** GET: topic, start_time. */
  meetingPath: (id: string) => `/meetings/${encodeId(id)}`,
  /** GET, paged: status=approved. */
  registrantsPath: (id: string) => `/meetings/${encodeId(id)}/registrants`,
  /** GET, paged: the participant report of the last ended instance of the meeting. */
  participantsPath: (id: string) => `/report/meetings/${encodeId(id)}/participants`,
  pageSize: 300,
  pageTokenParam: 'next_page_token',
  registrantStatusParam: 'status',
  registrantStatus: 'approved',
  /** Response keys. */
  keys: {
    accessToken: 'access_token',
    expiresIn: 'expires_in',
    nextPageToken: 'next_page_token',
    totalRecords: 'total_records',
    registrants: 'registrants',
    participants: 'participants',
    topic: 'topic',
    startTime: 'start_time',
  },
  /** Registrant row fields. */
  registrant: { id: 'id', email: 'email', firstName: 'first_name', lastName: 'last_name', createTime: 'create_time', joinUrl: 'join_url', status: 'status' },
  /** Participant report row fields. */
  participant: { name: 'name', email: 'user_email', joinTime: 'join_time', leaveTime: 'leave_time', registrantId: 'registrant_id', duration: 'duration' },
} as const

/** A meeting UUID that starts with / or contains // must be double encoded; a numeric id passes through. */
function encodeId(id: string): string {
  const s = String(id).trim()
  return s.startsWith('/') || s.includes('//') ? encodeURIComponent(encodeURIComponent(s)) : encodeURIComponent(s)
}

export class ZoomError extends Error {
  /** code: our error name (ZOOM_HTTP_400). zoomCode: Zoom's own numeric error code from the response body, the number only. */
  constructor(public readonly code: string, public readonly zoomCode: number | null = null) { super(code); this.name = 'ZoomError' }
}

/** Zoom's numeric error code from an error body ({"code": 4711, "message": ...}); the message is never kept. */
async function zoomCodeOf(res: Response): Promise<number | null> {
  const body = await res.json().catch(() => null) as Record<string, unknown> | null
  const n = Number(body?.code)
  return Number.isInteger(n) ? n : null
}

export interface ZoomRegistrantRow { id: string; email: string; first_name: string | null; last_name: string | null; create_time: string | null; join_url: string | null }
export interface ZoomParticipantRow { name: string | null; user_email: string | null; join_time: string; leave_time: string | null; registrant_id: string | null }

type FetchLike = typeof fetch

// ─── Token (cached in memory until shortly before it expires; refetched once on a 401, then fail) ─────────────────

let cached: { token: string; until: number } | null = null
const EARLY_MS = 120_000

export function configured(): boolean {
  return !!(process.env.ZOOM_ACCOUNT_ID && process.env.ZOOM_CLIENT_ID && process.env.ZOOM_CLIENT_SECRET)
}

async function token(f: FetchLike, force = false): Promise<string> {
  if (!force && cached && Date.now() < cached.until) return cached.token
  const account = process.env.ZOOM_ACCOUNT_ID, id = process.env.ZOOM_CLIENT_ID, secret = process.env.ZOOM_CLIENT_SECRET
  if (!account || !id || !secret) throw new ZoomError('ZOOM_NOT_CONFIGURED')
  const url = `${ZOOM.tokenUrl}?grant_type=${ZOOM.grantType}&account_id=${encodeURIComponent(account)}`
  let res: Response
  try {
    res = await f(url, { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` }, cache: 'no-store' })
  } catch { throw new ZoomError('ZOOM_TOKEN_NETWORK') }
  if (!res.ok) { cached = null; throw new ZoomError(`ZOOM_TOKEN_${res.status}`) }
  const body = await res.json().catch(() => null) as Record<string, unknown> | null
  const t = body?.[ZOOM.keys.accessToken]
  if (typeof t !== 'string' || !t) throw new ZoomError('ZOOM_TOKEN_MISSING')
  const ttl = Number(body?.[ZOOM.keys.expiresIn] ?? 3600) * 1000
  cached = { token: t, until: Date.now() + Math.max(0, ttl - EARLY_MS) }
  return t
}

/** One GET against the API. A 401 refetches the token once and retries; a second 401 fails. */
async function get(path: string, query: Record<string, string>, f: FetchLike): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams(query).toString()
  const url = `${ZOOM.apiBase}${path}${qs ? `?${qs}` : ''}`
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = await token(f, attempt > 0)
    let res: Response
    try { res = await f(url, { headers: { Authorization: `Bearer ${t}` }, cache: 'no-store' }) } catch { throw new ZoomError('ZOOM_NETWORK') }
    if (res.status === 401 && attempt === 0) { cached = null; continue }
    if (!res.ok) throw new ZoomError(`ZOOM_HTTP_${res.status}`, await zoomCodeOf(res))
    return (await res.json().catch(() => ({}))) as Record<string, unknown>
  }
  throw new ZoomError('ZOOM_HTTP_401')
}

/** Every page of a list, following next_page_token. Stops at 100 pages (30,000 rows). */
async function allPages<T>(path: string, key: string, query: Record<string, string>, f: FetchLike): Promise<T[]> {
  const out: T[] = []
  let next = ''
  for (let page = 0; page < 100; page++) {
    const body = await get(path, { ...query, page_size: String(ZOOM.pageSize), ...(next ? { [ZOOM.pageTokenParam]: next } : {}) }, f)
    const rows = body[key]
    if (Array.isArray(rows)) out.push(...(rows as T[]))
    next = String(body[ZOOM.keys.nextPageToken] ?? '')
    if (!next) break
  }
  return out
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)

// ─── The three calls ─────────────────────────────────────────────────────────────────────────────────────────────

/** Approved registrants of the meeting, all pages. */
export async function listRegistrants(meetingId: string, f: FetchLike = fetch): Promise<ZoomRegistrantRow[]> {
  const R = ZOOM.registrant
  const rows = await allPages<Record<string, unknown>>(ZOOM.registrantsPath(meetingId), ZOOM.keys.registrants,
    { [ZOOM.registrantStatusParam]: ZOOM.registrantStatus }, f)
  return rows.map((r) => ({ id: String(r[R.id] ?? ''), email: String(r[R.email] ?? '').trim().toLowerCase(), first_name: str(r[R.firstName]),
    last_name: str(r[R.lastName]), create_time: str(r[R.createTime]), join_url: str(r[R.joinUrl]) })).filter((r) => r.id)
}

/** The participant report of the past meeting, all pages: one row per join. */
export async function participantReport(meetingId: string, f: FetchLike = fetch): Promise<ZoomParticipantRow[]> {
  const P = ZOOM.participant
  const rows = await allPages<Record<string, unknown>>(ZOOM.participantsPath(meetingId), ZOOM.keys.participants, {}, f)
  return rows.map((r) => ({ name: str(r[P.name]), user_email: str(r[P.email])?.toLowerCase() ?? null, join_time: String(r[P.joinTime] ?? ''),
    leave_time: str(r[P.leaveTime]), registrant_id: str(r[P.registrantId]) })).filter((r) => r.join_time)
}

export interface ConnectionTest {
  token: 'obtained' | string
  meeting: { topic: string | null; start_time: string | null } | { error: string }
  registrants: number | { error: string }
  participant_report: 'allowed' | string
}

/**
 * The connection test: token obtained or the error name, the meeting's topic and start time, the registrant count,
 * and whether the participant report call is allowed. No token, no secret, no personal data.
 */
export async function connectionTest(meetingId: string, f: FetchLike = fetch): Promise<ConnectionTest> {
  // the HTTP status name, and Zoom's numeric code next to it when the body carries one (number only, no message text)
  const name = (e: unknown) => (e instanceof ZoomError ? (e.zoomCode !== null ? `${e.code} (Zoom code ${e.zoomCode})` : e.code) : 'ZOOM_ERROR')
  const out: ConnectionTest = { token: 'obtained', meeting: { error: 'not_run' }, registrants: { error: 'not_run' }, participant_report: 'not_run' }
  try { await token(f, true) } catch (e) { out.token = name(e); return out }
  try {
    const m = await get(ZOOM.meetingPath(meetingId), {}, f)
    out.meeting = { topic: str(m[ZOOM.keys.topic]), start_time: str(m[ZOOM.keys.startTime]) }
  } catch (e) { out.meeting = { error: name(e) } }
  try {
    const r = await get(ZOOM.registrantsPath(meetingId), { [ZOOM.registrantStatusParam]: ZOOM.registrantStatus, page_size: '1' }, f)
    const total = Number(r[ZOOM.keys.totalRecords])
    out.registrants = Number.isFinite(total) ? total : (Array.isArray(r[ZOOM.keys.registrants]) ? (r[ZOOM.keys.registrants] as unknown[]).length : 0)
  } catch (e) { out.registrants = { error: name(e) } }
  try {
    await get(ZOOM.participantsPath(meetingId), { page_size: '1' }, f)
    out.participant_report = 'allowed'
  } catch (e) {
    // a meeting that has not happened yet is expected to answer 404 here; a missing scope answers 400 or 403
    const c = name(e)
    out.participant_report = c.startsWith('ZOOM_HTTP_404') ? `${c} (no report yet, or meeting not found)` : c
  }
  return out
}

/** For tests: forget the cached token. */
export function resetTokenCache(): void { cached = null }
