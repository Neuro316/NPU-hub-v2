// src/lib/ads/spend.ts
// Meta ad spend import into public.ad_spend_daily (hub_254). One row per ad per day, every campaign in the ad account
// (the dashboard applies hub_ads.campaign_name_include when it reads, never here). Called by the cron route
// (src/app/api/cron/ads-spend) and by the Ads data route's "Run import now" (src/app/api/analytics/ads).
//
// Meta Marketing API, confirmed against developers.facebook.com on Dec 3 2026:
//   version v25.0: the newest version in the Marketing API changelog (graph-api/changelog/versions); v24.0 expired
//     Oct 6 2026.
//   GET /act_{id}/insights with level=ad, time_increment=1, time_range {since, until}, fields, limit
//     (marketing-api/reference/ad-account/insights).
//   fields: campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name, date_start, date_stop, spend (numeric
//     string), impressions, clicks (all clicks), inline_link_clicks (link clicks), reach, actions.
//   3 second video plays: the action_type video_view ("3-Second Video Views", marketing-api/reference/ads-action-stats).
//   Lead action types (same page, "Grouped Action Types"): lead ("All offsite leads plus all On-Facebook leads"),
//     offsite_conversion.fb_pixel_lead (pixel leads), onsite_conversion.lead_grouped ("All On-Facebook Leads"),
//     leadgen_grouped (Messenger and Instant Forms). They overlap, so exactly ONE is taken per row, in that order.
//   The token goes as the access_token parameter (the only form the docs show). No URL, token or paging link is ever
//     logged, returned or stored; Meta error text is scrubbed of the token before it is recorded.
//
// Window: the backfill marker (detail.backfill_reached in job_runs) says the days from today back to that date are
// all imported. With no rows for the org, or no marker, the backfill starts. Each run re-imports the last 7 days
// (Meta restates recent days), then continues the backfill toward 90 days, newest first, in chunks, until its time
// budget. A chunk is upserted only once every page of it is in hand, so a day is never half written. An explicit
// days option (1 to 90) imports exactly today and the days before it. Upsert key (org_id, platform, date, ad_id), so a
// day imported twice is replaced, never doubled.
import type { SupabaseClient } from '@supabase/supabase-js'
import { nyParts } from '@/lib/notify/rules'

export const NP_ORG = '00000000-0000-0000-0000-000000000001'
export const GRAPH_VERSION = 'v25.0'
export const INSIGHT_FIELDS = [
  'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name', 'date_start', 'date_stop',
  'spend', 'impressions', 'clicks', 'inline_link_clicks', 'reach', 'actions',
] as const
/** Exactly one lead action is counted per row: the first of these present. */
export const LEAD_ACTION_ORDER = ['lead', 'offsite_conversion.fb_pixel_lead', 'onsite_conversion.lead_grouped', 'leadgen_grouped'] as const
export const VIDEO_3S_ACTION = 'video_view'
export const SPEND_CONFLICT = 'org_id,platform,date,ad_id'
export const JOB = 'ads-spend'
export const BACKFILL_DAYS = 90
export const RECENT_DAYS = 7
export const CHUNK_DAYS = 10
export const SPEND_HOUR = 6
const REQUEST_TIMEOUT_MS = 20_000
const TRIES = 3
const BACKOFF_MS = [1_000, 3_000]
const UPSERT_BATCH = 500
const PAGE_LIMIT = 500

// ── pure parts (the harness tests these) ──────────────────────────────────────────────────────────────────────────

/** The cron runs only when it is the 6 o'clock hour in New York (fired at 10:05 and 11:05 UTC, EDT and EST). */
export const spendDue = (at: Date): boolean => nyParts(at).hour === SPEND_HOUR

/** The ad account id with the act_ prefix, whether or not it was set with one. */
export const actId = (raw: string): string => (raw.trim().startsWith('act_') ? raw.trim() : `act_${raw.trim()}`)

export interface MetaAction { action_type?: string; value?: string | number }
const actionList = (v: unknown): MetaAction[] => (Array.isArray(v) ? v.filter((a) => a && typeof a === 'object') : [])
const int = (v: unknown): number => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0 }
const intOrNull = (v: unknown): number | null => (v === undefined || v === null || v === '' ? null : int(v))

/** Meta-reported leads for a row: the first type of LEAD_ACTION_ORDER present, never a sum of types. 0 when none. */
export function leadsFromActions(actions: unknown): number {
  const list = actionList(actions)
  const picked = LEAD_ACTION_ORDER.map((t) => list.find((a) => a.action_type === t)).filter(Boolean) as MetaAction[]
  return picked.length ? int(picked[0].value) : 0
}

/** The count for one action type, or null when the row does not carry it. */
export function actionCount(actions: unknown, type: string): number | null {
  const a = actionList(actions).find((x) => x.action_type === type)
  return a ? int(a.value) : null
}

export interface SpendRow {
  org_id: string; platform: 'meta'; date: string
  campaign_id: string | null; campaign_name: string | null; adset_id: string | null; adset_name: string | null
  ad_id: string; ad_name: string | null
  spend: number; impressions: number; clicks: number; leads_reported: number
  link_clicks: number | null; reach: number | null; video_3s_plays: number | null
  raw: Record<string, unknown>; imported_at: string
}

const str = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v))
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** One insights row to one ad_spend_daily row; null when it has no ad id or day. raw is the row as Meta sent it. */
export function mapInsightRow(row: Record<string, unknown>, orgId: string, nowIso: string): SpendRow | null {
  const adId = str(row.ad_id), date = str(row.date_start)
  if (!adId || !date || !DAY.test(date)) return null
  const spend = Number(row.spend ?? 0)
  return {
    org_id: orgId, platform: 'meta', date,
    campaign_id: str(row.campaign_id), campaign_name: str(row.campaign_name),
    adset_id: str(row.adset_id), adset_name: str(row.adset_name),
    ad_id: adId, ad_name: str(row.ad_name),
    spend: Number.isFinite(spend) && spend > 0 ? Math.round(spend * 100) / 100 : 0,
    impressions: int(row.impressions), clicks: int(row.clicks),
    leads_reported: leadsFromActions(row.actions),
    link_clicks: intOrNull(row.inline_link_clicks), reach: intOrNull(row.reach),
    video_3s_plays: actionCount(row.actions, VIDEO_3S_ACTION),
    raw: row, imported_at: nowIso,
  }
}

/** YYYY-MM-DD plus n days (UTC calendar arithmetic). */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export interface Chunk { since: string; until: string }
/** from (newest) down to to (oldest), in CHUNK_DAYS pieces, newest first. */
export function chunks(from: string, to: string): Chunk[] {
  const out: Chunk[] = []
  for (let until = from; until >= to; until = addDays(until, -CHUNK_DAYS)) {
    const since = addDays(until, -(CHUNK_DAYS - 1))
    out.push({ since: since < to ? to : since, until })
  }
  return out
}

export interface Plan { mode: 'days' | 'backfill' | 'daily'; chunks: Chunk[]; floor: string }
/** What a run imports, from today (New York), the marker and an explicit days option. */
export function planRun(today: string, reached: string | null, days?: number): Plan {
  const floor = addDays(today, -(BACKFILL_DAYS - 1))
  if (days) return { mode: 'days', chunks: chunks(today, addDays(today, -(days - 1))), floor }
  const recent = chunks(today, addDays(today, -(RECENT_DAYS - 1)))
  if (reached && reached <= floor) return { mode: 'daily', chunks: recent, floor }
  const below = addDays(today, -RECENT_DAYS)
  const start = reached && addDays(reached, -1) < below ? addDays(reached, -1) : below
  return { mode: 'backfill', chunks: [...recent, ...chunks(start, floor)], floor }
}

// ── Meta calls ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface MetaErrorInfo { http: number | null; code: number | null; type: string | null; subcode: number | null; message: string; access_mode?: boolean }
export class MetaError extends Error {
  constructor(public info: MetaErrorInfo) { super(`meta error ${info.code ?? info.http ?? 'unknown'}`) }
}

/** Removes the token and any access_token parameter from text that may be recorded. */
export function scrub(text: string, token: string): string {
  let s = text
  if (token) s = s.split(token).join('[token]')
  return s.replace(/access_token=[^&\s"']+/gi, 'access_token=[token]').slice(0, 500)
}

/** A refusal that says the app needs Live mode or a higher access tier (the app is in Development mode). */
const ACCESS_MODE = /advanced access|full access|limited access|standard access|development mode|live mode|app review/i

type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<{ status: number; json(): Promise<any> }>
type Sleep = (ms: number) => Promise<void>

async function getJson(url: string, token: string, fetchImpl: Fetch, sleep: Sleep): Promise<any> {
  let last: MetaErrorInfo | null = null
  for (let i = 0; i < TRIES; i++) {
    if (i) await sleep(BACKOFF_MS[i - 1] ?? 3_000)
    let res: { status: number; json(): Promise<any> }
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (e: any) {
      // a timeout or network failure: retried like a 5xx; the error text never includes the URL
      last = { http: null, code: null, type: e?.name === 'TimeoutError' ? 'timeout' : 'network', subcode: null, message: scrub(String(e?.name ?? 'Error'), token) }
      continue
    }
    const body = await res.json().catch(() => null)
    if (res.status >= 200 && res.status < 300 && body && !body.error) return body
    const err = body?.error ?? {}
    const message = scrub(String(err.message ?? `HTTP ${res.status}`), token)
    last = {
      http: res.status, code: typeof err.code === 'number' ? err.code : null, type: typeof err.type === 'string' ? err.type : null,
      subcode: typeof err.error_subcode === 'number' ? err.error_subcode : null, message,
      ...(ACCESS_MODE.test(message) ? { access_mode: true } : {}),
    }
    if (res.status === 429 || res.status >= 500) continue
    throw new MetaError(last)
  }
  throw new MetaError(last ?? { http: null, code: null, type: null, subcode: null, message: 'no response' })
}

const GRAPH = 'https://graph.facebook.com/'

/** Every insights row for one chunk, all pages followed; throws before returning anything if any page fails. */
async function fetchChunk(account: string, token: string, c: Chunk, fetchImpl: Fetch, sleep: Sleep): Promise<Record<string, unknown>[]> {
  const q = new URLSearchParams({
    level: 'ad', time_increment: '1', time_range: JSON.stringify({ since: c.since, until: c.until }),
    fields: INSIGHT_FIELDS.join(','), limit: String(PAGE_LIMIT), access_token: token,
  })
  let url: string | null = `${GRAPH}${GRAPH_VERSION}/${encodeURIComponent(account)}/insights?${q}`
  const rows: Record<string, unknown>[] = []
  for (let page = 0; url && page < 200; page++) {
    const body = await getJson(url, token, fetchImpl, sleep)
    for (const r of Array.isArray(body.data) ? body.data : []) if (r && typeof r === 'object') rows.push(r)
    const next = body?.paging?.next
    url = typeof next === 'string' && next.startsWith(GRAPH) ? next : null
  }
  return rows
}

// ── the import ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ImportOpts {
  orgId?: string
  days?: number
  now?: Date
  budgetMs?: number
  fetchImpl?: Fetch
  sleep?: Sleep
}
export interface ImportResult { rows: number; detail: Record<string, unknown> }

/** The newest backfill marker recorded by an earlier run, or null. */
async function lastReached(db: SupabaseClient): Promise<string | null> {
  const { data, error } = await db.from('job_runs').select('detail').eq('job', JOB).eq('ok', true)
    .order('started_at', { ascending: false }).limit(50)
  if (error) throw new Error(`job_runs read: ${error.code ?? 'unknown'}`)
  for (const r of (data ?? []) as any[]) {
    const v = r?.detail?.backfill_reached
    if (typeof v === 'string' && DAY.test(v)) return v
  }
  return null
}

export async function importSpend(db: SupabaseClient, opts: ImportOpts = {}): Promise<ImportResult> {
  const token = process.env.META_SYSTEM_USER_TOKEN ?? ''
  const account = process.env.META_AD_ACCOUNT_ID ?? ''
  if (!token.trim()) return { rows: 0, detail: { skipped: 'META_SYSTEM_USER_TOKEN is not set' } }
  if (!account.trim()) return { rows: 0, detail: { skipped: 'META_AD_ACCOUNT_ID is not set' } }
  const days = opts.days
  if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= BACKFILL_DAYS)) {
    return { rows: 0, detail: { skipped: `days must be 1 to ${BACKFILL_DAYS}` } }
  }

  const orgId = opts.orgId ?? NP_ORG
  const now = opts.now ?? new Date()
  const started = Date.now()
  const budget = opts.budgetMs ?? 95_000
  const fetchImpl: Fetch = opts.fetchImpl ?? ((url, init) => fetch(url, { ...init, cache: 'no-store' }))
  const sleep: Sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))

  const { count, error: cErr } = await db.from('ad_spend_daily').select('id', { count: 'exact', head: true }).eq('org_id', orgId)
  if (cErr) throw new Error(`ad_spend_daily read: ${cErr.code ?? 'unknown'}`)
  const prev = count ? await lastReached(db) : null

  const today = nyParts(now).date
  const plan = planRun(today, prev, days)
  const campaigns = new Set<string>()
  let rows = 0, lastDone: Chunk | null = null, firstDone: Chunk | null = null, done = 0
  let metaError: MetaErrorInfo | null = null

  for (const c of plan.chunks) {
    if (Date.now() - started > budget) break
    let got: Record<string, unknown>[]
    try {
      got = await fetchChunk(actId(account), token, c, fetchImpl, sleep)
    } catch (e) {
      if (e instanceof MetaError) { metaError = e.info; break }
      throw e
    }
    const nowIso = new Date().toISOString()
    const mapped = got.map((r) => mapInsightRow(r, orgId, nowIso)).filter((r): r is SpendRow => !!r)
    for (let i = 0; i < mapped.length; i += UPSERT_BATCH) {
      const { error } = await db.from('ad_spend_daily').upsert(mapped.slice(i, i + UPSERT_BATCH), { onConflict: SPEND_CONFLICT })
      if (error) throw new Error(`ad_spend_daily upsert: ${error.code ?? 'unknown'}`)
    }
    for (const r of mapped) if (r.campaign_id || r.campaign_name) campaigns.add(r.campaign_id ?? r.campaign_name!)
    rows += mapped.length
    firstDone = firstDone ?? c
    lastDone = c
    done++
  }

  // chunks run newest first and stop at the first one not done, so everything from today to lastDone.since is in
  const reachedNow = lastDone && plan.chunks[0] && firstDone === plan.chunks[0] ? lastDone.since : null
  const reached = [prev, reachedNow].filter((x): x is string => !!x).sort()[0] ?? null
  const detail: Record<string, unknown> = {
    mode: plan.mode,
    window: { since: plan.chunks[plan.chunks.length - 1]?.since ?? today, until: today },
    written: lastDone && firstDone ? { oldest: lastDone.since, newest: firstDone.until } : null,
    days: lastDone && firstDone ? Math.round((Date.parse(firstDone.until) - Date.parse(lastDone.since)) / 86_400_000) + 1 : 0,
    chunks: { done, planned: plan.chunks.length },
    campaigns: campaigns.size,
    backfill_reached: reached,
    backfill_complete: !!reached && reached <= plan.floor,
    stopped_early: done < plan.chunks.length && !metaError,
    graph_version: GRAPH_VERSION,
  }
  if (metaError) detail.meta_error = metaError
  return { rows, detail }
}
