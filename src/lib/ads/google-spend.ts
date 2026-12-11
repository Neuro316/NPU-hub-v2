// src/lib/ads/google-spend.ts
// Google Ads spend import into public.ad_spend_daily under platform 'google' (hub-analytics inbox 012 Part B; Cameron
// approved Option 2 of docs/plans/google-ads-spend-source.md). One row per keyword per day, plus one row per campaign
// per day for cost outside keywords. No migration: the existing key (org_id, platform, date, ad_id) holds it.
//
// Google Ads API, confirmed against developers.google.com on Dec 10 2026 (pages quoted in the PR and report):
//   version v26 (sunset-dates: "v26 (Latest)", released Oct 14 2026); REST POST https://googleads.googleapis.com/<version>/customers/<id>/googleAds:searchStream
//     with {"query": GAQL}; the response is an array of batches, each with results in camelCase.
//   authentication, keyless (hub-analytics inbox 014; the org policy iam.disableServiceAccountKeyCreation forbids keys):
//     1. the Vercel OIDC token, which Vercel sets "to the x-vercel-oidc-token header on the Function's Request object"
//        (vercel.com/docs/oidc/access-other-services); the caller passes it in, VERCEL_OIDC_TOKEN is the fallback.
//        None: the run is skipped (NO_OIDC) before any request, so a run outside Vercel writes nothing.
//     2. Google STS, POST https://sts.googleapis.com/v1/token, form-encoded as Google's REST example: grant_type
//        token-exchange, audience //iam.googleapis.com/projects/<GCP_PROJECT_NUMBER>/locations/global/
//        workloadIdentityPools/<pool>/providers/<provider>, scope cloud-platform, requested_token_type access_token,
//        subject_token_type jwt, subject_token; no Authorization header. Reads access_token.
//     3. IAM Credentials, POST https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/<email>:generateAccessToken
//        with "Authorization: Bearer <STS token>" and {"scope": ["https://www.googleapis.com/auth/adwords"], "lifetime":
//        "3600s"}. Reads accessToken: the token the Ads API calls carry.
//   no developer-token header: developer tokens were sunset Sep 9 2026; access is per Cloud project.
//   login-customer-id: the manager's id, digits only, on every request (the accounts are reached through the manager).
//
// Accounts: NP and WNW, under manager 406-043-4519 (Cameron, Dec 10 2026). Ids come from env, used without dashes.
// Guard, every run, before any write: the manager's customer_client rows must hold both the NP and the WNW id;
// otherwise the run refuses, naming the ids it found.
//
// Rows, per customer per day:
//   keyword_view: ad_id <customer>:<ad group>:<criterion>, campaign_id and campaign_name, adset_id and adset_name from
//     the ad group, ad_name the keyword text, spend cost_micros / 1,000,000, impressions, clicks, link_clicks = clicks
//     (Google has no separate link clicks), leads_reported 0 (metrics.conversions, a DOUBLE on keyword_view, exists but
//     is not read until ruled), raw.
//   campaign remainder: a campaign's cost not covered by its keyword rows (Performance Max and other non-keyword
//     spend), ad_id <customer>:campaign:<campaign>, ad_name "(no keyword)".
//   balance: the day's rows must add up to the account's cost for that day (FROM customer), to the cent; a day that
//     does not is not written, and the difference goes into the job detail.
// Window and runs as the Meta import (spend.ts planRun): the first run backfills 90 days, then the last 7 days each run,
// in chunks inside the time budget, upserting on the existing key; a chunk is written only once all of it is in hand.
//
// Nothing secret is ever logged, returned or stored: the OIDC token, the STS token and the access token never leave
// this file, and Google's error text is scrubbed (scrubGoogle) of all three before it is recorded.
import type { SupabaseClient } from '@supabase/supabase-js'
import { nyParts } from '@/lib/notify/rules'
import { planRun, BACKFILL_DAYS, SPEND_CONFLICT, NP_ORG, type Chunk } from '@/lib/ads/spend'

export const GOOGLE_JOB = 'ads-spend-google'
export const ADS_API_VERSION = 'v26'
export const ADS_SCOPE = 'https://www.googleapis.com/auth/adwords'
export const STS_URL = 'https://sts.googleapis.com/v1/token'
export const STS_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
export const IAM_CREDENTIALS = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'
export const NO_OIDC = 'No Vercel OIDC token: the Google import runs only inside a Vercel production or preview function.'
const ADS_BASE = 'https://googleads.googleapis.com/'
export const GOOGLE_ENV = [
  'GCP_PROJECT_ID', 'GCP_PROJECT_NUMBER', 'GCP_SERVICE_ACCOUNT_EMAIL', 'GCP_WORKLOAD_IDENTITY_POOL_ID', 'GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID',
  'GOOGLE_ADS_CUSTOMER_ID_NP', 'GOOGLE_ADS_CUSTOMER_ID_WNW', 'GOOGLE_ADS_LOGIN_CUSTOMER_ID',
] as const
export const NO_KEYWORD_AD_NAME = '(no keyword)'
const REQUEST_TIMEOUT_MS = 20_000
const TRIES = 3
const BACKOFF_MS = [1_000, 3_000]
const UPSERT_BATCH = 500

/** A customer id as the API takes it: digits only (936-419-9090 is 9364199090). */
export const digits = (v: unknown): string => String(v ?? '').replace(/\D/g, '')

/** The first of the eight env names that is not set, or null. */
export function missingGoogleEnv(env: Record<string, string | undefined>): string | null {
  for (const k of GOOGLE_ENV) if (!String(env[k] ?? '').trim()) return k
  return null
}

/** Pure: cost_micros to dollars, rounded to the cent. 12,340,000 micros is 12.34. */
export function microsToDollars(micros: unknown): number {
  const m = Number(micros ?? 0)
  return Number.isFinite(m) ? Math.round(m / 10_000) / 100 : 0
}

// ── the guard ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type Guard = { ok: true } | { ok: false; found: string[]; missing: string[] }
/** Pure: both ids must be among the manager's customer_client ids. */
export function guardClients(found: readonly string[], np: string, wnw: string): Guard {
  const have = new Set(found.map(digits))
  const missing = [np, wnw].map(digits).filter((id) => !have.has(id))
  return missing.length ? { ok: false, found: Array.from(have).sort(), missing } : { ok: true }
}

// ── rows ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface GoogleSpendRow {
  org_id: string; platform: 'google'; date: string
  campaign_id: string | null; campaign_name: string | null; adset_id: string | null; adset_name: string | null
  ad_id: string; ad_name: string | null
  spend: number; impressions: number; clicks: number; leads_reported: number
  link_clicks: number | null; reach: null; video_3s_plays: null
  raw: Record<string, unknown>; imported_at: string
}
/** A result row as searchStream returns it (camelCase). */
export type AdsResult = Record<string, any>

const s = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v))
const n = (v: unknown): number => { const x = Number(v ?? 0); return Number.isFinite(x) && x > 0 ? Math.round(x) : 0 }
const DAY = /^\d{4}-\d{2}-\d{2}$/
const micros = (r: AdsResult): number => { const x = Number(r?.metrics?.costMicros ?? 0); return Number.isFinite(x) ? x : 0 }

/** One keyword_view result to one row; null without a date or ids. */
export function mapKeywordRow(r: AdsResult, customer: string, orgId: string, nowIso: string): GoogleSpendRow | null {
  const date = s(r?.segments?.date), ag = s(r?.adGroup?.id), crit = s(r?.adGroupCriterion?.criterionId)
  if (!date || !DAY.test(date) || !ag || !crit) return null
  const clicks = n(r?.metrics?.clicks)
  return {
    org_id: orgId, platform: 'google', date,
    campaign_id: s(r?.campaign?.id), campaign_name: s(r?.campaign?.name), adset_id: ag, adset_name: s(r?.adGroup?.name),
    ad_id: `${customer}:${ag}:${crit}`, ad_name: s(r?.adGroupCriterion?.keyword?.text),
    spend: microsToDollars(micros(r)), impressions: n(r?.metrics?.impressions), clicks, leads_reported: 0,
    link_clicks: clicks, reach: null, video_3s_plays: null, raw: r, imported_at: nowIso,
  }
}

export interface DayBalance { customer: string; date: string; stored: number; account: number; difference: number }
export interface DayPlan { rows: GoogleSpendRow[]; unbalanced: DayBalance[] }

/**
 * Pure: one customer's rows for a chunk, and the days that do not balance. Keyword rows as they are; per campaign per
 * day, the cost not covered by its keyword rows as a "(no keyword)" row; then per day, the stored rows must add up to
 * the account's cost (FROM customer), compared in cents. A day that does not is left out entirely and reported.
 */
export function planDays(customer: string, keyword: readonly AdsResult[], campaign: readonly AdsResult[], account: readonly AdsResult[],
  orgId: string, nowIso: string): DayPlan {
  const rows: GoogleSpendRow[] = []
  const kwMicros = new Map<string, { m: number; imp: number; clk: number }>()
  for (const r of keyword) {
    const row = mapKeywordRow(r, customer, orgId, nowIso)
    if (!row) continue
    rows.push(row)
    const k = `${row.date}|${row.campaign_id ?? ''}`
    const a = kwMicros.get(k) ?? { m: 0, imp: 0, clk: 0 }
    a.m += micros(r); a.imp += row.impressions; a.clk += row.clicks
    kwMicros.set(k, a)
  }
  for (const r of campaign) {
    const date = s(r?.segments?.date), cid = s(r?.campaign?.id)
    if (!date || !DAY.test(date) || !cid) continue
    const kw = kwMicros.get(`${date}|${cid}`) ?? { m: 0, imp: 0, clk: 0 }
    const rest = micros(r) - kw.m
    if (Math.round(rest / 10_000) <= 0) continue
    const clicks = Math.max(0, n(r?.metrics?.clicks) - kw.clk)
    rows.push({
      org_id: orgId, platform: 'google', date, campaign_id: cid, campaign_name: s(r?.campaign?.name), adset_id: null, adset_name: null,
      ad_id: `${customer}:campaign:${cid}`, ad_name: NO_KEYWORD_AD_NAME, spend: microsToDollars(rest),
      impressions: Math.max(0, n(r?.metrics?.impressions) - kw.imp), clicks, leads_reported: 0, link_clicks: clicks,
      reach: null, video_3s_plays: null, raw: r, imported_at: nowIso,
    })
  }
  const accountOf = new Map<string, number>()
  for (const r of account) { const d = s(r?.segments?.date); if (d && DAY.test(d)) accountOf.set(d, (accountOf.get(d) ?? 0) + micros(r)) }
  const storedOf = new Map<string, number>()
  for (const r of rows) storedOf.set(r.date, (storedOf.get(r.date) ?? 0) + Math.round(r.spend * 100))
  const unbalanced: DayBalance[] = []
  for (const date of Array.from(new Set([...Array.from(accountOf.keys()), ...Array.from(storedOf.keys())])).sort()) {
    const stored = storedOf.get(date) ?? 0, acct = Math.round((accountOf.get(date) ?? 0) / 10_000)
    if (stored !== acct) unbalanced.push({ customer, date, stored: stored / 100, account: acct / 100, difference: (stored - acct) / 100 })
  }
  const bad = new Set(unbalanced.map((u) => u.date))
  return { rows: rows.filter((r) => !bad.has(r.date)), unbalanced }
}

// ── errors ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface GoogleErrorInfo { http: number | null; status: string | null; code: string | null; message: string }
export class GoogleAdsError extends Error {
  constructor(public info: GoogleErrorInfo) { super(`google ads error ${info.status ?? info.http ?? 'unknown'}`) }
}

/**
 * Pure: text that may be recorded, with every secret taken out: the given secrets (access token, private key),
 * any PEM block, a Bearer value, access_token, assertion and private_key values, and a credential in a URL. Cut to 500.
 */
export function scrubGoogle(text: string, secrets: readonly string[] = []): string {
  let t = String(text ?? '')
  for (const x of secrets) if (x && x.length >= 8) t = t.split(x).join('[secret]')
  return t
    .replace(/-----BEGIN [A-Z ]*-----[\s\S]*?(-----END [A-Z ]*-----|$)/g, '[key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [token]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[jwt]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[token]')
    .replace(/(access_token|accessToken|subject_token|subjectToken|assertion|private_key|refresh_token|client_secret)("?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1$2[secret]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[credentials]@')
    .slice(0, 500)
}

/** Pure: Google's error body (an object, or an array whose first item has error) to the recorded info, scrubbed. */
export function errorInfo(http: number, body: unknown, secrets: readonly string[]): GoogleErrorInfo {
  const b: any = Array.isArray(body) ? body.find((x) => x && x.error) ?? body[0] : body
  const err = b?.error ?? {}
  const first = Array.isArray(err.details) ? err.details.flatMap((d: any) => (Array.isArray(d?.errors) ? d.errors : []))[0] : null
  const code = first?.errorCode && typeof first.errorCode === 'object' ? Object.entries(first.errorCode).map(([k, v]) => `${k}.${v}`)[0] ?? null : null
  return {
    http, status: typeof err.status === 'string' ? err.status : typeof err.code === 'number' ? `code ${err.code}` : null, code,
    message: scrubGoogle(String(first?.message ?? err.message ?? `HTTP ${http}`), secrets),
  }
}

// ── calls ─────────────────────────────────────────────────────────────────────────────────────────────────────────

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<any> }>
type Sleep = (ms: number) => Promise<void>
async function post(url: string, headers: Record<string, string>, body: string, secrets: readonly string[], fetchImpl: Fetch, sleep: Sleep): Promise<any> {
  let last: GoogleErrorInfo | null = null
  for (let i = 0; i < TRIES; i++) {
    if (i) await sleep(BACKOFF_MS[i - 1] ?? 3_000)
    let res: { status: number; json(): Promise<any> }
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (e: any) {
      // a timeout or network failure is retried like a 5xx; the recorded text never holds the URL or a header
      last = { http: null, status: e?.name === 'TimeoutError' ? 'timeout' : 'network', code: null, message: scrubGoogle(String(e?.name ?? 'Error'), secrets) }
      continue
    }
    const json = await res.json().catch(() => null)
    const failed = !json || (Array.isArray(json) ? json.some((x) => x && x.error) : !!json.error)
    if (res.status >= 200 && res.status < 300 && !failed) return json
    last = errorInfo(res.status, json, secrets)
    if (res.status === 429 || res.status >= 500) continue
    throw new GoogleAdsError(last)
  }
  throw new GoogleAdsError(last ?? { http: null, status: null, code: null, message: 'no response' })
}

export interface GoogleClient {
  search(customer: string, query: string): Promise<AdsResult[]>
}

/** A client bound to one access token and the manager id. */
export function adsClient(token: string, loginCustomer: string, fetchImpl: Fetch, sleep: Sleep, secrets: readonly string[]): GoogleClient {
  return {
    async search(customer, query) {
      const url = `${ADS_BASE}${ADS_API_VERSION}/customers/${digits(customer)}/googleAds:searchStream`
      const headers = { authorization: `Bearer ${token}`, 'login-customer-id': digits(loginCustomer), 'content-type': 'application/json' }
      const body = await post(url, headers, JSON.stringify({ query }), secrets, fetchImpl, sleep)
      const batches = Array.isArray(body) ? body : [body]
      return batches.flatMap((b: any) => (Array.isArray(b?.results) ? b.results : []))
    },
  }
}

export const CLIENTS_QUERY = 'SELECT customer_client.id, customer_client.descriptive_name, customer_client.level, customer_client.manager FROM customer_client'
const between = (c: Chunk) => `segments.date BETWEEN '${c.since}' AND '${c.until}'`
export const keywordQuery = (c: Chunk) => `SELECT segments.date, campaign.id, campaign.name, ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, metrics.cost_micros, metrics.impressions, metrics.clicks FROM keyword_view WHERE ${between(c)}`
export const campaignQuery = (c: Chunk) => `SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign WHERE ${between(c)}`
export const accountQuery = (c: Chunk) => `SELECT segments.date, metrics.cost_micros FROM customer WHERE ${between(c)}`

// ── the import ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface GoogleImportOpts {
  orgId?: string
  now?: Date
  budgetMs?: number
  env?: Record<string, string | undefined>
  fetchImpl?: Fetch
  sleep?: Sleep
  /** the Vercel OIDC token from the request's x-vercel-oidc-token header; VERCEL_OIDC_TOKEN when absent */
  oidcToken?: string | null
  /** tests: an access token instead of the OIDC, STS and generateAccessToken exchange */
  tokenImpl?: () => Promise<string>
}

/** The STS audience: the workload identity provider's full name, by project NUMBER (never the project id). */
export const stsAudience = (env: Record<string, string | undefined>): string =>
  `//iam.googleapis.com/projects/${String(env.GCP_PROJECT_NUMBER ?? '').trim()}/locations/global/workloadIdentityPools/${String(env.GCP_WORKLOAD_IDENTITY_POOL_ID ?? '').trim()}/providers/${String(env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID ?? '').trim()}`

/** OIDC token to STS token to the service account's access token (scope adwords). Every token joins `secrets`. */
async function federatedAccessToken(env: Record<string, string | undefined>, oidc: string, fetchImpl: Fetch, sleep: Sleep, secrets: string[]): Promise<string> {
  const sts = await post(STS_URL, { 'content-type': 'application/x-www-form-urlencoded' }, new URLSearchParams({
    audience: stsAudience(env),
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    scope: STS_SCOPE,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    subject_token: oidc,
  }).toString(), secrets, fetchImpl, sleep)
  const stsToken = typeof sts?.access_token === 'string' ? sts.access_token : ''
  if (!stsToken) throw new GoogleAdsError({ http: null, status: 'no_token', code: null, message: 'the STS response had no access_token' })
  secrets.push(stsToken)
  const email = String(env.GCP_SERVICE_ACCOUNT_EMAIL ?? '').trim()
  const gen = await post(`${IAM_CREDENTIALS}${encodeURIComponent(email)}:generateAccessToken`,
    { authorization: `Bearer ${stsToken}`, 'content-type': 'application/json' },
    JSON.stringify({ scope: [ADS_SCOPE], lifetime: '3600s' }), secrets, fetchImpl, sleep)
  const token = typeof gen?.accessToken === 'string' ? gen.accessToken : ''
  if (!token) throw new GoogleAdsError({ http: null, status: 'no_token', code: null, message: 'generateAccessToken returned no accessToken' })
  secrets.push(token)
  return token
}
export interface GoogleImportResult { rows: number; detail: Record<string, unknown> }

async function lastReached(db: SupabaseClient): Promise<string | null> {
  const { data, error } = await db.from('job_runs').select('detail').eq('job', GOOGLE_JOB).eq('ok', true)
    .order('started_at', { ascending: false }).limit(50)
  if (error) throw new Error(`job_runs read: ${error.code ?? 'unknown'}`)
  for (const r of (data ?? []) as any[]) {
    const v = r?.detail?.backfill_reached
    if (typeof v === 'string' && DAY.test(v)) return v
  }
  return null
}

export async function importGoogleSpend(db: SupabaseClient, opts: GoogleImportOpts = {}): Promise<GoogleImportResult> {
  const env = opts.env ?? (process.env as Record<string, string | undefined>)
  const missing = missingGoogleEnv(env)
  if (missing) return { rows: 0, detail: { skipped: `${missing} is not set` } }
  // fail closed outside Vercel: no OIDC token, no request and no write
  const oidc = String(opts.oidcToken ?? env.VERCEL_OIDC_TOKEN ?? '').trim()
  if (!oidc && !opts.tokenImpl) return { rows: 0, detail: { skipped: NO_OIDC } }
  const np = digits(env.GOOGLE_ADS_CUSTOMER_ID_NP), wnw = digits(env.GOOGLE_ADS_CUSTOMER_ID_WNW), manager = digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID)
  const orgId = opts.orgId ?? NP_ORG
  const now = opts.now ?? new Date()
  const started = Date.now()
  const budget = opts.budgetMs ?? 60_000
  const fetchImpl: Fetch = opts.fetchImpl ?? ((url, init) => fetch(url, { ...init, cache: 'no-store' }))
  const sleep: Sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const secrets: string[] = oidc ? [oidc] : []

  let token: string
  try {
    token = opts.tokenImpl ? await opts.tokenImpl() : await federatedAccessToken(env, oidc, fetchImpl, sleep, secrets)
  } catch (e) {
    if (e instanceof GoogleAdsError) return { rows: 0, detail: { google_error: { step: 'token', ...e.info } } }
    throw e
  }
  secrets.push(token)
  const client = adsClient(token, manager, fetchImpl, sleep, secrets)

  // the guard, before anything is read from or written to the database
  let found: string[]
  try {
    found = (await client.search(manager, CLIENTS_QUERY)).map((r) => digits(r?.customerClient?.id)).filter(Boolean)
  } catch (e) {
    if (e instanceof GoogleAdsError) return { rows: 0, detail: { google_error: { step: 'customer_client', ...e.info } } }
    throw e
  }
  const g = guardClients(found, np, wnw)
  if (!g.ok) return { rows: 0, detail: { refused: `customer id(s) ${g.missing.join(', ')} not under manager ${manager}; found: ${g.found.join(', ') || 'none'}`, found: g.found, missing: g.missing } }

  const { count, error: cErr } = await db.from('ad_spend_daily').select('id', { count: 'exact', head: true }).eq('org_id', orgId).eq('platform', 'google')
  if (cErr) throw new Error(`ad_spend_daily read: ${cErr.code ?? 'unknown'}`)
  const prev = count ? await lastReached(db) : null
  const today = nyParts(now).date
  const plan = planRun(today, prev)
  let rows = 0, done = 0, firstDone: Chunk | null = null, lastDone: Chunk | null = null
  const unbalanced: DayBalance[] = []
  let googleError: (GoogleErrorInfo & { step: string }) | null = null

  for (const c of plan.chunks) {
    if (Date.now() - started > budget) break
    const planned: GoogleSpendRow[] = []
    let short = false
    try {
      for (const customer of [np, wnw]) {
        const [kw, camp, acct] = [await client.search(customer, keywordQuery(c)), await client.search(customer, campaignQuery(c)), await client.search(customer, accountQuery(c))]
        const d = planDays(customer, kw, camp, acct, orgId, new Date().toISOString())
        planned.push(...d.rows)
        if (d.unbalanced.length) { unbalanced.push(...d.unbalanced); short = true }
      }
    } catch (e) {
      if (e instanceof GoogleAdsError) { googleError = { step: 'search', ...e.info }; break }
      throw e
    }
    for (let i = 0; i < planned.length; i += UPSERT_BATCH) {
      const { error } = await db.from('ad_spend_daily').upsert(planned.slice(i, i + UPSERT_BATCH), { onConflict: SPEND_CONFLICT })
      if (error) throw new Error(`ad_spend_daily upsert: ${error.code ?? 'unknown'}`)
    }
    rows += planned.length
    // a chunk with an unbalanced day is written (its balanced days) but does not move the backfill marker past it
    if (short) break
    firstDone = firstDone ?? c
    lastDone = c
    done++
  }

  const reachedNow = lastDone && plan.chunks[0] && firstDone === plan.chunks[0] ? lastDone.since : null
  const reached = [prev, reachedNow].filter((x): x is string => !!x).sort()[0] ?? null
  const detail: Record<string, unknown> = {
    mode: plan.mode, api_version: ADS_API_VERSION, customers: [np, wnw],
    window: { since: plan.chunks[plan.chunks.length - 1]?.since ?? today, until: today },
    chunks: { done, planned: plan.chunks.length },
    backfill_reached: reached, backfill_complete: !!reached && reached <= plan.floor,
    stopped_early: done < plan.chunks.length && !googleError && !unbalanced.length,
  }
  if (unbalanced.length) detail.unbalanced = unbalanced
  if (googleError) detail.google_error = googleError
  return { rows, detail }
}

export { BACKFILL_DAYS }
