// src/lib/ads/roi.ts
// Ads dashboard row logic and settings (Choose Your Year, Dec 15 2026). Pure functions, no I/O, so the harness
// (scripts/ads/analytics-tamper.cjs) tests them directly. Two imports, both pure: the same-person rule (groupPeople) and
// the shared qualified-lead rule (isQualifiedLead, src/lib/ads/contract.ts).
//
// Rows: H0 to H9 and W1 are the hook rows (H7 replaced H4 in the ads published Dec 5 2026; H2, H3 and H4 stay for history). A spend row whose ad name has no hook is "baseline" (earlier and other
// campaigns, shown by campaign_name, never added into the hook totals). A contact with no ad, or an ad name with no
// hook, is "organic".
//
// PRIVACY: the webinar scorecard (end of this file) reads contact_attribution.q2 only to count qualified leads inside
// the Hub. q1, q2, qualifiers and the q tags are never sent anywhere from this file or from /api/analytics/ads: no
// Meta call, no audience, no export, never in the response.
import { groupPeople } from '@/lib/contacts/same-person'
import { isQualifiedLead } from '@/lib/ads/contract'

export const HOOK_ROWS = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8', 'H9', 'W1'] as const
export type HookRow = (typeof HOOK_ROWS)[number]
export type AdsRow = HookRow | 'organic' | 'baseline'

const H_TOKEN = /^H[0-9]$/
const tokens = (s: string | null | undefined): string[] =>
  (s ?? '').split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toUpperCase())

/**
 * The row for an ad name (and its ad set name). W1 wins when either name has a W1 token; otherwise the first H0 to H9
 * token of the ad name; otherwise baseline for a spend row and organic for a contact. Tokens are split on anything
 * that is not a letter or a digit, without regard to case, so H7, H10 and W12 are not hooks. A bare "H0" or "W1"
 * (the Klaviyo cyy_utm_content form) parses the same way.
 */
export function rowOf(name: string | null | undefined, adsetName: string | null | undefined, kind: 'spend' | 'contact'): AdsRow {
  const own = tokens(name)
  if (own.includes('W1') || tokens(adsetName).includes('W1')) return 'W1'
  const h = own.find((t) => H_TOKEN.test(t))
  if (h) return h as HookRow
  return kind === 'spend' ? 'baseline' : 'organic'
}

/**
 * hub_ads.campaign_name_include: an empty list (after dropping blank entries) keeps every campaign. Otherwise a
 * campaign is kept when its name contains any entry, without regard to case, ignoring leading and trailing spaces.
 * A null campaign name is kept only when the list is empty.
 */
export function includeCampaign(campaignName: string | null | undefined, includeList: readonly string[]): boolean {
  const list = includeList.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
  if (!list.length) return true
  if (campaignName == null) return false
  const name = campaignName.trim().toLowerCase()
  return list.some((x) => name.includes(x))
}

/**
 * hub_ads.campaign_name_exclude (hub-analytics inbox 007, fix 3): true when the campaign name contains any entry,
 * matched the way the include list matches (case ignored, entries trimmed, blank entries dropped). An empty list
 * excludes nothing; a null name is never excluded.
 */
export function excludeCampaign(campaignName: string | null | undefined, excludeList: readonly string[]): boolean {
  const entries = excludeList.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
  if (!entries.length || campaignName == null) return false
  const lowered = campaignName.trim().toLowerCase()
  return entries.some((x) => lowered.includes(x))
}

export interface CampaignLists { campaign_name_include: readonly string[]; campaign_name_exclude: readonly string[] }

/**
 * THE rule for whether a campaign's spend counts anywhere on the Ads page (tiles, Spend by hook, Earlier and other
 * campaigns, By ad, webinar spend, What we kept, readiness marks, the no-leads flag and every export): it passes the
 * include list and matches no exclude entry. Exclude wins over include.
 */
export function countsCampaign(campaignName: string | null | undefined, lists: CampaignLists): boolean {
  return includeCampaign(campaignName, lists.campaign_name_include) && !excludeCampaign(campaignName, lists.campaign_name_exclude)
}

export type CampaignState = 'kept' | 'not included' | 'excluded'
/** For the settings panel: excluded (the exclude list wins), else left out by the include list, else kept. */
export function campaignState(campaignName: string | null | undefined, lists: CampaignLists): CampaignState {
  if (excludeCampaign(campaignName, lists.campaign_name_exclude)) return 'excluded'
  return includeCampaign(campaignName, lists.campaign_name_include) ? 'kept' : 'not included'
}

/** "Left out: $<amount> in <n> campaigns matching the exclude list", over the rows given (the selected range). */
export function leftOut(rows: readonly Pick<SpendLike, 'campaign_name' | 'spend'>[], lists: CampaignLists): { amount: number; campaigns: number } {
  let amount = 0
  const names = new Set<string>()
  for (const r of rows) {
    if (!excludeCampaign(r.campaign_name, lists.campaign_name_exclude)) continue
    amount += n0(r.spend); names.add(r.campaign_name ?? '')
  }
  return { amount: Math.round(amount * 100) / 100, campaigns: names.size }
}

// ── settings ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface HubAds {
  dataset_id: string
  attribution_window_days: number
  phase1_cost: number
  phase2_cohort_cost: number
  phase3_cohort_cost: number
  cohort_size: number
  program_prices: { phase1: number; series: number; [k: string]: unknown }
  complaint_alert_rate: number
  campaign_name_include: string[]
  /** campaigns left out of every table, total and export (fix 3); default the Sensorium marketplace boosts */
  campaign_name_exclude: string[]
  /** Conversions API switch (src/lib/ads/capi.ts). Off by default; turning it on needs Cameron's go. */
  capi_enabled: boolean
  /** When not empty, sends go to Meta's Test Events and never consume the queue. */
  capi_test_event_code: string
  /** Google Ads customer id (digits) to brand, so NP and WNW Google spend stay apart. Empty: the two env ids are used. */
  google_customer_brands: Record<string, 'np' | 'wnw'>
  [k: string]: unknown
}

/** The values hub_254 seeded; any missing or invalid value falls back to these. */
export const HUB_ADS_DEFAULTS: HubAds = {
  dataset_id: '',
  attribution_window_days: 30,
  phase1_cost: 550,
  phase2_cohort_cost: 1250,
  phase3_cohort_cost: 3000,
  cohort_size: 5,
  program_prices: { phase1: 3297, series: 5747 },
  complaint_alert_rate: 0.001,
  campaign_name_include: [],
  campaign_name_exclude: ['Marketplace listing boosted'],
  capi_enabled: false,
  capi_test_event_code: '',
  google_customer_brands: {},
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown, ok: (n: number) => boolean, dflt: number): number =>
  typeof v === 'number' && Number.isFinite(v) && ok(v) ? v : dflt
const money = (n: number) => n >= 0

/** Each check, shared with the settings panel so the browser and the parser agree. */
export const HUB_ADS_VALID = {
  attribution_window_days: (n: number) => Number.isInteger(n) && n >= 1 && n <= 365,
  cohort_size: (n: number) => Number.isInteger(n) && n >= 1,
  complaint_alert_rate: (n: number) => n >= 0 && n <= 1,
  money,
}

/** hub_ads as stored, typed. Unknown keys are kept; missing or invalid values get their default. */
export function parseHubAds(value: unknown): HubAds {
  const v = isObj(value) ? value : {}
  const d = HUB_ADS_DEFAULTS
  const pp = isObj(v.program_prices) ? v.program_prices : {}
  return {
    ...v,
    dataset_id: typeof v.dataset_id === 'string' ? v.dataset_id : d.dataset_id,
    attribution_window_days: num(v.attribution_window_days, HUB_ADS_VALID.attribution_window_days, d.attribution_window_days),
    phase1_cost: num(v.phase1_cost, money, d.phase1_cost),
    phase2_cohort_cost: num(v.phase2_cohort_cost, money, d.phase2_cohort_cost),
    phase3_cohort_cost: num(v.phase3_cohort_cost, money, d.phase3_cohort_cost),
    cohort_size: num(v.cohort_size, HUB_ADS_VALID.cohort_size, d.cohort_size),
    program_prices: {
      ...pp,
      phase1: num(pp.phase1, money, d.program_prices.phase1),
      series: num(pp.series, money, d.program_prices.series),
    },
    complaint_alert_rate: num(v.complaint_alert_rate, HUB_ADS_VALID.complaint_alert_rate, d.complaint_alert_rate),
    campaign_name_include: Array.isArray(v.campaign_name_include)
      ? v.campaign_name_include.filter((x): x is string => typeof x === 'string')
      : [...d.campaign_name_include],
    // a missing key gets the default; a list saved on purpose, even an empty one, is kept as saved
    campaign_name_exclude: Array.isArray(v.campaign_name_exclude)
      ? v.campaign_name_exclude.filter((x): x is string => typeof x === 'string')
      : [...d.campaign_name_exclude],
    // only a real true turns the Conversions API on
    capi_enabled: v.capi_enabled === true,
    capi_test_event_code: typeof v.capi_test_event_code === 'string' ? v.capi_test_event_code.trim() : d.capi_test_event_code,
    // only digit ids mapped to np or wnw are kept; anything else is dropped
    google_customer_brands: isObj(v.google_customer_brands)
      ? Object.fromEntries(Object.entries(v.google_customer_brands)
        .map(([k, b]) => [k.replace(/\D/g, ''), b] as const).filter(([k, b]) => !!k && (b === 'np' || b === 'wnw'))) as Record<string, 'np' | 'wnw'>
      : {},
  }
}

/** Phase 2 and Phase 3 are fixed per cohort; per person is the cohort cost divided by cohort_size. */
export const perPerson = (cohortCost: number, cohortSize: number): number | null => ratio(cohortCost, cohortSize)

// ── ratios ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** n / d, or null (never Infinity or NaN) when d is 0 or either side is not a finite number. Shown as a dash. */
export function ratio(n: number, d: number): number | null {
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null
  const r = n / d
  return Number.isFinite(r) ? r : null
}

/** A send alerts when complaints over delivered is greater than the rate. No delivered message never alerts. */
export function complaintAlert(complaints: number, delivered: number, rate: number): boolean {
  const r = ratio(complaints, delivered)
  return r !== null && delivered > 0 && r > rate
}

// ── the spend tables ──────────────────────────────────────────────────────────────────────────────────────────────

export interface SpendLike {
  campaign_name: string | null
  adset_name: string | null
  ad_name: string | null
  spend: number | string
  impressions: number | string
  link_clicks: number | string | null
  /** Meta's clicks (all); optional so older callers need not send it */
  clicks?: number | string | null
  leads_reported: number | string
  /** daily reach for this ad and day; null when Meta sent none */
  reach?: number | string | null
  /** 3 second video plays; null when the ad recorded none (an image ad) */
  video_3s_plays?: number | string | null
}

export interface Line {
  spend: number
  impressions: number
  link_clicks: number
  leads_reported: number
  link_ctr: number | null
  cpm: number | null
  cost_per_lead: number | null
  /** 3 second plays over the impressions of the rows that recorded plays; null when no row recorded any */
  hold_rate: number | null
  /** impressions over the sum of daily reach: a lower bound on true frequency (see frequencyAtLeast) */
  frequency: number | null
  /** Meta's clicks (all) */
  clicks: number
  /**
   * Ad-day rows where Meta reported more link clicks (inline_link_clicks) than clicks (all). Meta defines them
   * separately: clicks is "The number of clicks on your ads"; inline_link_clicks counts "clicks on links to select
   * destinations or experiences, on or off Facebook-owned properties" with "a fixed 1-day-click attribution window"
   * (marketing-api/reference/ad-account/insights, read Dec 4 2026). Shown as a mark beside link CTR; the totals and
   * link CTR (link clicks over impressions) are unchanged.
   */
  link_over_clicks: number
}

const DAY_MS = 86_400_000
const n0 = (v: unknown) => { const x = Number(v ?? 0); return Number.isFinite(x) ? x : 0 }
const empty = (): Sums => ({ spend: 0, impressions: 0, link_clicks: 0, leads_reported: 0, clicks: 0, link_over_clicks: 0 })
type Sums = { spend: number; impressions: number; link_clicks: number; leads_reported: number; clicks?: number; link_over_clicks?: number; plays?: number | null; playImpressions?: number; reach?: number[] }
function add(s: Sums, r: SpendLike) {
  s.spend += n0(r.spend); s.impressions += n0(r.impressions); s.link_clicks += n0(r.link_clicks); s.leads_reported += n0(r.leads_reported)
  s.clicks = (s.clicks ?? 0) + n0(r.clicks)
  if (r.link_clicks != null && r.link_clicks !== '' && r.clicks != null && r.clicks !== '' && n0(r.link_clicks) > n0(r.clicks)) s.link_over_clicks = (s.link_over_clicks ?? 0) + 1
  if (r.video_3s_plays != null && r.video_3s_plays !== '') {
    s.plays = (s.plays ?? 0) + n0(r.video_3s_plays); s.playImpressions = (s.playImpressions ?? 0) + n0(r.impressions)
  }
  if (r.reach != null && r.reach !== '') (s.reach ??= []).push(n0(r.reach))
}

/** Hold rate: 3 second plays over impressions. null (a dash) when no video plays were recorded. */
export function holdRate(plays: number | null | undefined, impressions: number): number | null {
  if (plays == null) return null
  return ratio(plays, impressions)
}

/**
 * Frequency (at least): impressions over the SUM of daily reach. Daily reach does not add up across days (a person
 * reached on two days is counted twice), so the sum overstates people reached and this understates true frequency.
 * The range's own reach would need a Meta call; the page never makes one.
 */
export function frequencyAtLeast(impressions: number, dailyReach: readonly number[]): number | null {
  const reached = dailyReach.reduce((sum, r) => sum + r, 0)
  return ratio(impressions, reached)
}

/** The ratios for a line: cost per lead (Meta-reported), link CTR, CPM, hold rate, frequency (at least). */
export function line(s: Sums): Line {
  const spend = Math.round(s.spend * 100) / 100
  return {
    spend, impressions: s.impressions, link_clicks: s.link_clicks, leads_reported: s.leads_reported,
    link_ctr: ratio(s.link_clicks, s.impressions),
    cpm: ratio(s.spend * 1000, s.impressions),
    cost_per_lead: ratio(s.spend, s.leads_reported),
    hold_rate: holdRate(s.plays, s.playImpressions ?? 0),
    frequency: s.reach?.length ? frequencyAtLeast(s.impressions, s.reach) : null,
    clicks: s.clicks ?? 0, link_over_clicks: s.link_over_clicks ?? 0,
  }
}

export interface SpendTables {
  hooks: (Line & { row: HookRow })[]
  totals: Line
  baseline: (Line & { campaign_name: string })[]
  baselineTotal: Line
}

/**
 * Hook rows H0 to H9 then W1 (always all eleven, zeros when there is no spend), the hook totals, and the baseline by
 * campaign_name (sorted by spend), from spend rows that count (countsCampaign). Baseline is never in the hook totals.
 */
export function spendTables(rows: readonly SpendLike[], lists: CampaignLists): SpendTables {
  const hooks = new Map<HookRow, Sums>(HOOK_ROWS.map((h) => [h, empty()]))
  const base = new Map<string, Sums>()
  const tot = empty(), baseTot = empty()
  for (const r of rows) {
    if (!countsCampaign(r.campaign_name, lists)) continue
    const row = rowOf(r.ad_name, r.adset_name, 'spend')
    // a hook token with no row in HOOK_ROWS is never dropped: it is counted under its campaign, like baseline
    const hook = row === 'baseline' || row === 'organic' ? undefined : hooks.get(row)
    if (!hook) {
      const k = r.campaign_name ?? '(no campaign name)'
      if (!base.has(k)) base.set(k, empty())
      add(base.get(k)!, r); add(baseTot, r)
    } else {
      add(hook, r); add(tot, r)
    }
  }
  return {
    hooks: HOOK_ROWS.map((h) => ({ row: h, ...line(hooks.get(h)!) })),
    totals: line(tot),
    baseline: Array.from(base.entries()).map(([campaign_name, s]) => ({ campaign_name, ...line(s) })).sort((a, b) => b.spend - a.spend),
    baselineTotal: line(baseTot),
  }
}

// ── by ad, readiness marks ────────────────────────────────────────────────────────────────────────────────────────
// Build Plan section 6: "early read at 1,000 impressions on CTR and hold rate; decide on bookings only after about 20
// leads or $150 spent per ad" and "a fatigued ad is flagged at frequency above 3 with rising cost". The marks say a
// read is possible; they never say Kill or Scale.

export const EARLY_READ_IMPRESSIONS = 1000
export const DECISION_LEADS = 20
export const DECISION_SPEND = 150
export const FATIGUE_FREQUENCY = 3

export function readiness(l: Pick<Line, 'impressions' | 'leads_reported' | 'spend' | 'frequency'>): string[] {
  const out: string[] = []
  if (l.impressions >= EARLY_READ_IMPRESSIONS) out.push('Early read')
  if (l.leads_reported >= DECISION_LEADS || l.spend >= DECISION_SPEND) out.push('Decision ready')
  if (l.frequency !== null && l.frequency > FATIGUE_FREQUENCY) out.push('Fatigue watch')
  return out
}

export interface AdLine extends Line {
  ad_id: string; ad_name: string | null; row: HookRow | 'baseline'; adset_name: string | null; campaign_name: string | null
  first_day: string; last_day: string; live: LiveState; marks: string[]
}

// ── live (hub-analytics inbox 007, fix 1) ─────────────────────────────────────────────────────────────────────────
// Ruled: "live means spend on today or yesterday in New York time. If the newest imported_at is older than 36 hours,
// show "no recent import" instead of live or not live." today comes from the caller (the route passes the New York
// date at request time, the harness a fixed one), never from the rows.

export const STALE_IMPORT_HOURS = 36
export type LiveState = 'live' | 'not live' | 'no recent import'
export interface LiveClock {
  /** the New York date at request time, YYYY-MM-DD */
  today: string
  /** the newest imported_at in ad_spend_daily, or null when nothing was ever imported */
  lastImportedAt: string | null
  now: Date
}

/** The newest import is recent when it is at most 36 hours before now; exactly 36 hours is still recent. */
export function importRecent(lastImportedAt: string | null, now: Date): boolean {
  const at = lastImportedAt ? Date.parse(lastImportedAt) : NaN
  if (!Number.isFinite(at)) return false
  return now.getTime() - at <= STALE_IMPORT_HOURS * 3_600_000
}

/** live: the ad's last day with spend is today or yesterday (New York); no recent import overrides both. */
export function liveState(lastSpendDay: string, clock: LiveClock): LiveState {
  if (!importRecent(clock.lastImportedAt, clock.now)) return 'no recent import'
  const ref = clock.today
  const yesterday = new Date(Date.parse(`${ref}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10)
  return !!lastSpendDay && lastSpendDay >= yesterday ? 'live' : 'not live'
}

/**
 * One line per ad with spend in the rows (already limited to the range) that count (countsCampaign), sorted by spend.
 * live: see liveState.
 */
export function adTable(rows: readonly (DatedSpend & { ad_id: string })[], lists: CampaignLists, clock: LiveClock): AdLine[] {
  const kept = rows.filter((r) => countsCampaign(r.campaign_name, lists))
  const by = new Map<string, { last: DatedSpend & { ad_id: string }; sums: Sums; first: string; lastDay: string }>()
  for (const r of kept) {
    let a = by.get(r.ad_id)
    if (!a) { a = { last: r, sums: empty(), first: '', lastDay: '' }; by.set(r.ad_id, a) }
    add(a.sums, r)
    if (r.date >= a.last.date) a.last = r
    if (n0(r.spend) > 0) {
      if (!a.first || r.date < a.first) a.first = r.date
      if (r.date > a.lastDay) a.lastDay = r.date
    }
  }
  return Array.from(by.entries()).filter(([, a]) => a.sums.spend > 0).map(([ad_id, a]) => {
    const l = line(a.sums)
    const row = rowOf(a.last.ad_name, a.last.adset_name, 'spend')
    return {
      ...l, ad_id, ad_name: a.last.ad_name, row: row === 'organic' ? 'baseline' : row, adset_name: a.last.adset_name,
      campaign_name: a.last.campaign_name, first_day: a.first, last_day: a.lastDay, live: liveState(a.lastDay, clock), marks: readiness(l),
    }
  }).sort((x, y) => y.spend - x.spend)
}

// ── no leads recorded (hub-analytics inbox 007, fix 4) ─────────────────────────────────────────────────────────────
// Ruled: flag "a campaign [with] 50 or more landing page views and zero Meta-reported leads over its last 3 days with
// spend". Landing page views are the landing_page_view action in the row's raw insights (raw->actions); a row
// without that action counts 0. Only rows that count (countsCampaign) are read.

export const NOLEAD_VIEWS = 50
export const NOLEAD_DAYS = 3
/** the banner shows a flagged campaign whose last day with spend is today or within this many days before it */
export const NOLEAD_RECENT_DAYS = 7
export const LANDING_PAGE_VIEW_ACTION = 'landing_page_view'

/** landing_page_view from a raw actions list; 0 when the list or the action is missing. */
export function landingPageViews(actions: unknown): number {
  if (!Array.isArray(actions)) return 0
  const a = actions.find((x) => x && typeof x === 'object' && (x as { action_type?: unknown }).action_type === LANDING_PAGE_VIEW_ACTION)
  return a ? Math.max(0, n0((a as { value?: unknown }).value)) : 0
}

export interface NoLeadFlag {
  campaign_name: string | null
  /** the day after the campaign's last day with leads, or its first day with spend when it never had one */
  since: string
  last_spend_day: string
  /** landing page views over the last 3 days with spend */
  views: number
  /** last day with spend is today or within NOLEAD_RECENT_DAYS before it: shown in the page banner */
  banner: boolean
}

/**
 * Per campaign: its last NOLEAD_DAYS dates with spend above 0. Flagged when those days together hold NOLEAD_VIEWS or
 * more landing page views and 0 Meta-reported leads. Fewer than NOLEAD_DAYS days with spend is never flagged.
 */
export function noLeadFlags(rows: readonly (DatedSpend & { actions?: unknown })[], lists: CampaignLists, today: string): NoLeadFlag[] {
  const byCampaign = new Map<string, { name: string | null; days: Map<string, { spend: number; leads: number; views: number }> }>()
  for (const r of rows) {
    if (!countsCampaign(r.campaign_name, lists)) continue
    const k = r.campaign_name ?? ''
    let c = byCampaign.get(k)
    if (!c) { c = { name: r.campaign_name ?? null, days: new Map() }; byCampaign.set(k, c) }
    const d = c.days.get(r.date) ?? { spend: 0, leads: 0, views: 0 }
    d.spend += n0(r.spend); d.leads += n0(r.leads_reported); d.views += landingPageViews(r.actions)
    c.days.set(r.date, d)
  }
  const recentFrom = new Date(Date.parse(`${today}T00:00:00Z`) - NOLEAD_RECENT_DAYS * DAY_MS).toISOString().slice(0, 10)
  const out: NoLeadFlag[] = []
  byCampaign.forEach((c) => {
    const all = Array.from(c.days.entries()).sort((a, b) => (a[0] < b[0] ? 1 : -1))
    const spent = all.filter(([, d]) => d.spend > 0)
    if (spent.length < NOLEAD_DAYS) return
    const last = spent.slice(0, NOLEAD_DAYS)
    const views = last.reduce((t, [, d]) => t + d.views, 0)
    const leads = last.reduce((t, [, d]) => t + d.leads, 0)
    if (!(views >= NOLEAD_VIEWS && leads === 0)) return
    const lastLead = all.find(([, d]) => d.leads > 0)?.[0]
    const since = lastLead
      ? new Date(Date.parse(`${lastLead}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
      : spent[spent.length - 1][0]
    const lastSpend = spent[0][0]
    out.push({ campaign_name: c.name, since, last_spend_day: lastSpend, views, banner: lastSpend >= recentFrom })
  })
  return out.sort((a, b) => (a.last_spend_day < b.last_spend_day ? 1 : -1))
}

// ── CSV (built in the browser, the way src/app/(dashboard)/ehr/accounting/page.tsx does) ──────────────────────────

/** One cell: quoted, with quotes doubled, when it holds a comma, a quote or a line break. null is empty. */
export function csvCell(v: string | number | null | undefined): string {
  const s = v == null ? '' : String(v)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
export const toCsv = (lines: readonly (readonly (string | number | null | undefined)[])[]): string =>
  lines.map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n'

// ── webinar scorecard ─────────────────────────────────────────────────────────────────────────────────────────────
// One row per webinar (Cameron's scorecard, Operating System doc item 6; rulings in hub-analytics-chat-inbox 005).
// A later webinar is one more WEBINARS entry.

export interface Webinar {
  key: string
  label: string
  /** pipelines.legacy_key of the webinar's pipeline (hub_255) */
  pipelineKey: string
  /** org_settings key holding start_at */
  settingsKey: string
  showRateTarget: number
  /** first day of the spend window (hub_campaigns.ad_start); absent or null: no start boundary, today's rule */
  adStart?: string | null
  /** last day of the spend window (hub_campaigns.ad_end); absent or null: the New York date of start_at */
  adEnd?: string | null
  /** the Zoom meeting ids of the other campaigns: their attendance never counts here */
  otherMeetings?: string[]
}
export const WEBINARS: readonly Webinar[] = [
  { key: 'cyy_dec15', label: 'Choose Your Year, Dec 15', pipelineKey: 'pipeline-cyy-dec15', settingsKey: 'hub_cyy', showRateTarget: 0.4 },
]

/** contact_attribution.source values that make a registrant. university and participant_import never do. */
export const ROW_SOURCES: readonly string[] = ['klaviyo_cyy', 'zoom_direct', 'meta_lead_form', 'live_page']
/** The ad_events the scorecard reads. */
export const SCORE_EVENTS = ['attended', 'booked', 'held', 'enrolled'] as const
/** The one giveaway prize tag (contract.ts TAGS.giveawayWinnerPhase1; copied, so roi.ts keeps its one import). */
export const GIVEAWAY_TAG = 'giveaway_winner:phase1'
/** external_id prefix of an enrolled row the Hub derived from a platform payment (Ingest contract v5 section 13). */
export const PAYMENT_PREFIX = 'payment:'

export interface ScoreContact { id: string; email?: string | null; phone?: string | null; custom_fields?: unknown; tags?: string[] | null }
export interface ScoreAttribution {
  contact_id: string; source: string; first_touch_at: string
  ad_name?: string | null; adset_name?: string | null; utm_content?: string | null
  /** when the row was written: the person's arrival in the Hub (speed to first call, second clock) */
  created_at?: string | null
  /** set by the Zoom registrant sync */
  zoom_registrant_id?: string | null
  /** the Q2 answer as Ingest stores it (label or slug); read for the qualified count only, never returned */
  q2?: string | null
}
export interface ScoreEvent {
  contact_id: string; event: string; at: string
  /** dollars, set on enrolled */
  value?: number | string | null
  /** booking:<id>, payment:<id>, zoom:<meeting id>, ... */
  external_id?: string | null
  /** attended: { minutes, stayed_to_end, ... }. Read for stayed_to_end only; never returned. */
  metadata?: unknown
  /** when the row was written (Events as of) */
  created_at?: string | null
}
export interface DatedSpend extends SpendLike { date: string }

export const inWebinarRow = (source: string | null | undefined): boolean => ROW_SOURCES.includes(String(source ?? ''))

/** An event counts when it is at or before first touch plus the window (hub_ads.attribution_window_days). The boundary instant counts. */
export function inWindow(at: string, firstTouch: string, days: number): boolean {
  return Date.parse(at) <= Date.parse(firstTouch) + days * DAY_MS
}

/**
 * Qualified lead: the shared rule, isQualifiedLead in src/lib/ads/contract.ts (attended AND q2 ready_now or
 * in_the_next_few_months; Cameron, Dec 4 2026). No local rule: the scorecard calls it through this one name.
 */
const QUAL: (attended: boolean, q2: string | null) => boolean = isQualifiedLead

/** A person's q2 as Ingest reads it (contact_attribution.q2): from their earliest first touch that has one, else null. */
export function personQ2(rows: readonly (ScoreAttribution | undefined)[]): string | null {
  return rows.filter((a): a is ScoreAttribution => !!a && !!String(a.q2 ?? '').trim())
    .sort((a, b) => Date.parse(a.first_touch_at) - Date.parse(b.first_touch_at))[0]?.q2 ?? null
}

/**
 * The row's state, so a missing import never reads as a result: waiting (no person in the row), registered (before
 * start_at), waiting_attendance (at or after start_at, no person in the row attended) or ready.
 */
export type ScoreState = 'waiting' | 'registered' | 'waiting_attendance' | 'ready'
export function scoreState(registrants: number, attendees: number, startAt: string, now: Date): ScoreState {
  if (!(registrants > 0)) return 'waiting'
  if (now.getTime() < Date.parse(startAt)) return 'registered'
  if (!(attendees > 0)) return 'waiting_attendance'
  return 'ready'
}

const amount = (v: number | string | null | undefined): number | null => {
  if (v == null || v === '') return null
  const x = Number(v)
  return Number.isFinite(x) ? x : null
}

/**
 * A person's revenue from their in-window enrolled rows. When any of them is a derived payment row (external_id
 * payment:<id>), only those count, so one purchase written by both the University route and the derivation counts
 * once; otherwise the other rows count. Several rows add up; one external_id counts once. null when no counted row has an amount.
 */
export function personRevenue(enrolled: readonly Pick<ScoreEvent, 'external_id' | 'value'>[]): number | null {
  const derived = enrolled.filter((e) => String(e.external_id ?? '').startsWith(PAYMENT_PREFIX))
  const use = derived.length ? derived : enrolled
  // one external_id counts once, even when it sits on two cards of the person
  const seen = new Set<string>()
  const once = use.filter((e) => { const k = String(e.external_id ?? ''); if (!k) return true; if (seen.has(k)) return false; seen.add(k); return true })
  const vals = once.map((e) => amount(e.value)).filter((v): v is number => v !== null)
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null
}

export const isGiveawayWinner = (tags: readonly string[]): boolean => tags.some((t) => String(t).trim().toLowerCase() === GIVEAWAY_TAG)

/** Buyers over calls held. With no held call it is 'n/a' (not a dash, not 0%). */
export function closeRate(buyers: number, held: number): number | 'n/a' {
  if (!(held > 0)) return 'n/a'
  return buyers / held
}

/** A person's hook row: rowOf on their ad_name when present, otherwise utm_content, with adset_name; no hook is organic. */
export function personHook(a: Pick<ScoreAttribution, 'ad_name' | 'adset_name' | 'utm_content'>): HookRow | 'organic' {
  const name = a.ad_name && a.ad_name.trim() ? a.ad_name : a.utm_content
  const row = rowOf(name, a.adset_name, 'contact')
  return row === 'baseline' ? 'organic' : row
}

export interface WebinarSpend { total: number; byHook: Record<HookRow, number> }

/**
 * Webinar spend: rows that count (countsCampaign), whose rowOf is H0 to H9 or W1, dated on or before lastDate (the
 * New York date of the webinar's start_at, or hub_campaigns.ad_end) and, when the campaign has an ad start, on or after
 * firstDate (hub_271), so a later webinar does not count an earlier one's spend. No firstDate: no start boundary, which
 * is Dec 15's rule. Baseline-named rows are never in it. Independent of the page's range.
 */
export function webinarSpend(rows: readonly DatedSpend[], lists: CampaignLists, lastDate: string, firstDate: string | null = null): WebinarSpend {
  const byHook = Object.fromEntries(HOOK_ROWS.map((h) => [h, 0])) as Record<HookRow, number>
  let total = 0
  for (const r of rows) {
    const row = rowOf(r.ad_name, r.adset_name, 'spend')
    if (!(r.date <= lastDate && (firstDate == null || r.date >= firstDate) && countsCampaign(r.campaign_name, lists) && row !== 'baseline' && row !== 'organic')) continue
    total += n0(r.spend)
    if (row in byHook) byHook[row as HookRow] += n0(r.spend)
  }
  const cents = (x: number) => Math.round(x * 100) / 100
  return { total: cents(total), byHook: Object.fromEntries(HOOK_ROWS.map((h) => [h, cents(byHook[h])])) as Record<HookRow, number> }
}

export interface ScoreCols {
  registrants: number
  attendees: number
  show_rate: number | null
  qualified: number
  booked: number
  held: number
  close_rate: number | 'n/a'
  buyers: number
  /** null for organic, which has no spend */
  spend: number | null
  cost_per_booked_call: number | null
  /** booked, held and buyers that fell outside the window (a person counted inside is not counted here) */
  outside: { booked: number; held: number; buyers: number }
  /** What we kept */
  margin: Margin
  /** giveaway winners with no revenue: not buyers, not in close rate; their delivery is Giveaway delivery */
  winners_left_out: number
  /** attendees whose attended event has stayed_to_end true */
  stayed: number
  /** persons with a zoom_registrant_id on any card */
  zoom_registered: number
}

// ── margin ("What we kept") ───────────────────────────────────────────────────────────────────────────────────────
// Ruling 5 (Cameron, Nov 30 2026): "Phase 1 $550 per enrollment; Phase 2 $1,250 fixed per cohort; Phase 3 $3,000
// fixed per cohort; cohort size default 5." Every buyer costs phase1_cost; a series buyer also costs (phase2 plus
// phase3 cohort cost) divided by cohort_size. All four numbers come from hub_ads (parseHubAds).

export type Program = 'phase1' | 'series'
/** Series when the value is at or above the midpoint of the Phase 1 and series prices; otherwise (and for null) Phase 1. */
export function programOf(value: number | null, prices: HubAds['program_prices']): Program {
  return value !== null && value >= (prices.phase1 + prices.series) / 2 ? 'series' : 'phase1'
}
export function deliveryCost(program: Program, ads: HubAds): number {
  const later = program === 'series' ? (ads.phase2_cohort_cost + ads.phase3_cohort_cost) / ads.cohort_size : 0
  return ads.phase1_cost + later
}

export interface Margin {
  revenue: number
  /** buyers whose enrolled value is null: they add nothing to revenue and are costed as Phase 1 */
  no_amount: number
  delivery: number
  /** null for organic, which has no spend */
  ad_spend: number | null
  /** giveaway winners with no revenue, each at phase1_cost; not in delivery */
  giveaway_winners: number
  giveaway_delivery: number
  /** revenue minus delivery minus giveaway delivery minus ad spend; can be negative */
  kept: number
}
/** values: one per buyer inside the window (their enrolled value, or null when it has none). winners: giveaway winners left out of buyers. */
export function margin(values: readonly (number | null)[], ads: HubAds, adSpend: number | null, winners = 0): Margin {
  const cents = (x: number) => Math.round(x * 100) / 100
  const revenue = values.reduce<number>((sum, v) => sum + (v ?? 0), 0)
  const delivery = values.reduce<number>((sum, v) => sum + deliveryCost(programOf(v, ads.program_prices), ads), 0)
  const giveaway = winners * ads.phase1_cost
  return {
    revenue: cents(revenue), no_amount: values.filter((v) => v === null).length, delivery: cents(delivery),
    ad_spend: adSpend, giveaway_winners: winners, giveaway_delivery: cents(giveaway), kept: cents(revenue - delivery - giveaway - (adSpend ?? 0)),
  }
}

interface Person {
  hook: HookRow | 'organic'; value: number | null; attended: boolean; qualified: boolean
  inside: Record<'booked' | 'held' | 'enrolled', boolean>; outside: Record<'booked' | 'held' | 'enrolled', boolean>
  winner: boolean; stayed: boolean; zoom: boolean
}

function cols(people: readonly Person[], spend: number | null, ads: HubAds): ScoreCols {
  const c = (f: (p: Person) => boolean) => people.filter(f).length
  const registrants = people.length, attendees = c((p) => p.attended), booked = c((p) => p.inside.booked)
  const held = c((p) => p.inside.held), buyers = c((p) => p.inside.enrolled)
  return {
    registrants, attendees, show_rate: ratio(attendees, registrants), qualified: c((p) => p.qualified),
    booked, held, close_rate: closeRate(buyers, held), buyers,
    spend, cost_per_booked_call: spend === null ? null : ratio(spend, booked),
    margin: margin(people.filter((p) => p.inside.enrolled).map((p) => p.value), ads, spend, c((p) => p.winner)),
    winners_left_out: c((p) => p.winner), stayed: c((p) => p.stayed), zoom_registered: c((p) => p.zoom),
    outside: { booked: c((p) => !p.inside.booked && p.outside.booked), held: c((p) => !p.inside.held && p.outside.held), buyers: c((p) => !p.inside.enrolled && p.outside.enrolled) },
  }
}

const byContact = <T extends { contact_id: string }>(rows: readonly T[]): Map<string, T[]> => {
  const m = new Map<string, T[]>()
  for (const r of rows) { const l = m.get(r.contact_id); if (l) l.push(r); else m.set(r.contact_id, [r]) }
  return m
}

/**
 * The persons of a webinar row: contacts grouped with the same-person rule (groupPeople, on these rows only), kept
 * when one of their cards has an attribution row from ROW_SOURCES. touches are those rows, earliest first touch first.
 */
export function rowPeople(contacts: readonly ScoreContact[], attribution: readonly ScoreAttribution[]): { cards: ScoreContact[]; touches: ScoreAttribution[] }[] {
  const attrOf = new Map(attribution.map((a) => [a.contact_id, a]))
  const groups = groupPeople([...contacts])
  const out: { cards: ScoreContact[]; touches: ScoreAttribution[] }[] = []
  for (const g of groups) {
    const touches = g.map((c) => attrOf.get(c.id)).filter((a): a is ScoreAttribution => !!a && inWebinarRow(a.source))
      .sort((a, b) => Date.parse(a.first_touch_at) - Date.parse(b.first_touch_at))
    if (touches.length) out.push({ cards: g, touches })
  }
  return out
}

/**
 * Attended without registering: persons (same-person rule) with an attended event on a card in the pipeline and no
 * card whose attribution source is one of ROW_SOURCES. A count only; they are not in the row or the show rate.
 */
export function walkIns(contacts: readonly ScoreContact[], attribution: readonly ScoreAttribution[], events: readonly ScoreEvent[]): number {
  const attrOf = new Map(attribution.map((a) => [a.contact_id, a]))
  const attendedIds = new Set(events.filter((e) => e.event === 'attended').map((e) => e.contact_id))
  let n = 0
  for (const g of groupPeople([...contacts])) {
    if (g.some((c) => inWebinarRow(attrOf.get(c.id)?.source))) continue
    if (g.some((c) => attendedIds.has(c.id))) n++
  }
  return n
}

export interface Scorecard {
  row: ScoreCols; hooks: (ScoreCols & { hook: HookRow | 'organic' })[]
  /** attended without registering (row level only) */
  walk_ins: number
  /** newest created_at among the ad_events rows of the row's persons, or null */
  events_as_of: string | null
}

/**
 * The eight columns for one webinar, and the same per hook (H0 to H9, W1, organic; they add up to the row for every
 * count). contacts are every contact with a card in the webinar's pipeline; attribution and events are theirs.
 * A person is in the row when one of their cards has an attribution row from ROW_SOURCES. One person counts once:
 * cards are grouped with the same-person rule (groupPeople, on these rows only). Their first touch is the earliest
 * first_touch_at among those attribution rows, their hook comes from that row, their events are all their cards'
 * events and their tags all their cards' tags.
 */
export function scorecard(contacts: readonly ScoreContact[], attribution: readonly ScoreAttribution[], events: readonly ScoreEvent[],
  windowDays: number, spend: WebinarSpend, ads: HubAds = HUB_ADS_DEFAULTS): Scorecard {
  const evOf = byContact(events)
  const allAttr = new Map(attribution.map((a) => [a.contact_id, a]))
  const people: Person[] = []
  let asOf: number | null = null
  for (const { cards: g, touches } of rowPeople(contacts, attribution)) {
    const first = touches[0]
    const evs = g.flatMap((c) => evOf.get(c.id) ?? [])
    const tags = g.flatMap((c) => c.tags ?? [])
    for (const e of evs) { const t = Date.parse(String(e.created_at ?? '')); if (Number.isFinite(t) && (asOf === null || t > asOf)) asOf = t }
    const has = (kind: string, inside: boolean) => evs.some((e) => e.event === kind && inWindow(e.at, first.first_touch_at, windowDays) === inside)
    const attended = evs.some((e) => e.event === 'attended')
    const q2 = personQ2(g.map((c) => allAttr.get(c.id)))
    const qualified = QUAL(attended, q2)
    const stayed = evs.some((e) => e.event === 'attended' && isObj(e.metadata) && e.metadata.stayed_to_end === true)
    // a buyer's value: personRevenue of their enrolled rows inside the window (payment: rows first), or null
    const value = personRevenue(evs.filter((e) => e.event === 'enrolled' && inWindow(e.at, first.first_touch_at, windowDays)))
    // a giveaway winner with no revenue is not a buyer; their delivery is Giveaway delivery
    const winnerFree = isGiveawayWinner(tags) && !(value !== null && value > 0)
    people.push({
      hook: personHook(first), value, attended, qualified,
      inside: { booked: has('booked', true), held: has('held', true), enrolled: has('enrolled', true) && !winnerFree },
      outside: { booked: has('booked', false), held: has('held', false), enrolled: has('enrolled', false) && !winnerFree },
      winner: winnerFree, stayed, zoom: g.some((c) => !!String(allAttr.get(c.id)?.zoom_registrant_id ?? '').trim()),
    })
  }

  const byHook = new Map<HookRow | 'organic', Person[]>([...HOOK_ROWS, 'organic' as const].map((h) => [h, []]))
  for (const p of people) byHook.get(p.hook)!.push(p)
  return {
    row: cols(people, spend.total, ads),
    hooks: Array.from(byHook.entries()).map(([hook, list]) => ({ hook, ...cols(list, hook === 'organic' ? null : spend.byHook[hook], ads) })),
    walk_ins: walkIns(contacts, attribution, events),
    events_as_of: asOf === null ? null : new Date(asOf).toISOString(),
  }
}

// ── Workbook downloads (Shane's ruling Dec 5 2026, 12:33 PM CST) ───────────────────────────────────────────────────
// Choose Your Year workbook requests (neuroprogeny.com/workbook, lead-capture source np-cyy-workbook, Hub Ingest PR
// #128) get their own line on the Ads page. They are never webinar registrants (website_workbook is not in
// ROW_SOURCES), never in the webinar scorecard, never Meta-reported leads and never in cost per lead. No cost per
// download: the spend is shared.
//
// The count: persons (same-person rule) with at least one contact_timeline online_resource_requested row whose
// metadata.source is np-cyy-workbook in the range. That row is written on EVERY request. The workbook lead row
// (workbook:<email>) and the website_workbook first touch are written only for a contact that had none, so counting
// either would lose everyone who registered or came from an ad first. A person who downloads twice counts once.
// Only live contacts count: archived_at and merged_into_id both null, the person rule used elsewhere on the page (a
// test download on a contact that was then archived is left out; so is a request recorded on a card later merged).
// The hook is the person's first touch (earliest contact_attribution row on any of their cards, any source): an H0 to
// H7 or W1 hook as rowOf reads it; "other" when the first touch carries an ad name or utm_content that is not a hook;
// "organic" when it carries neither or the person has no attribution row.

export type WorkbookBucket = HookRow | 'organic' | 'other'
export interface WorkbookRequest { contact_id: string; source: string | null }
export interface WorkbookDownloads { total: number; byHook: Record<WorkbookBucket, number> }

export type WorkbookContact = ScoreContact & { archived_at?: string | null; merged_into_id?: string | null }

export function workbookDownloads(requests: readonly WorkbookRequest[], sourceId: string, contacts: readonly WorkbookContact[],
  attribution: readonly Pick<ScoreAttribution, 'contact_id' | 'first_touch_at' | 'ad_name' | 'adset_name' | 'utm_content'>[]): WorkbookDownloads {
  const byHook = Object.fromEntries([...HOOK_ROWS, 'organic', 'other'].map((h) => [h, 0])) as Record<WorkbookBucket, number>
  const asked = new Set(requests.filter((r) => String(r.source ?? '').trim() === sourceId).map((r) => r.contact_id))
  const cards = contacts.filter((c) => asked.has(c.id))
    .filter((c) => c.archived_at == null && c.merged_into_id == null)
  const touches = new Map<string, (typeof attribution)[number][]>()
  for (const a of attribution) { const l = touches.get(a.contact_id) ?? []; l.push(a); touches.set(a.contact_id, l) }
  let total = 0
  for (const person of groupPeople(cards.slice())) {
    total++
    const first = person.flatMap((c) => touches.get(c.id) ?? [])
      .sort((a, b) => Date.parse(String(a.first_touch_at)) - Date.parse(String(b.first_touch_at)))[0]
    const named = !!first && !!(String(first.ad_name ?? '').trim() || String(first.utm_content ?? '').trim())
    const hook = first ? personHook(first) : 'organic'
    byHook[hook !== 'organic' ? hook : named ? 'other' : 'organic']++
  }
  return { total, byHook }
}

// ── speed to first call ───────────────────────────────────────────────────────────────────────────────────────────
// Ruling, hub-analytics-chat-inbox 002: attempt within 24 hours for v1, labeled "called within 24 h". Two clocks,
// because Dec 15 sign-ups sit in Klaviyo and reach the Hub by import days later.

export const SPEED_EXCLUDE_TAGS: readonly string[] = ['do_not_call', 'existing_client']
const H24_MS = 24 * 3_600_000
const digits10 = (p: unknown) => { const d = String(p ?? '').replace(/\D/g, ''); return d.length >= 10 }

export interface CallRow { contact_id: string; started_at: string }
export interface SpeedClock {
  /** median minutes to the first outbound call attempt; a person not yet called counts the minutes waited so far */
  median_minutes: number | null
  /** share of persons whose first attempt came within 24 hours of the clock start (the boundary counts) */
  within_24h: number | null
  called: number
}
export interface Speed {
  persons: number
  left_out: { total: number; do_not_call: number; existing_client: number; no_phone: number }
  from_signup: SpeedClock
  from_arrival: SpeedClock
}

export function median(xs: readonly number[]): number | null {
  if (!xs.length) return null
  const v = [...xs].sort((a, b) => a - b), m = Math.floor(v.length / 2)
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

/** One clock: minutes from start to the first call at or after it (or to now when there is none), and whether within 24 h. */
export function clockResult(start: number, callTimes: readonly number[], now: number): { minutes: number; within: boolean; called: boolean } {
  const first = callTimes.filter((t) => t >= start).reduce<number | null>((m, t) => (m === null || t < m ? t : m), null)
  const minutes = Math.max(0, Math.round(((first ?? now) - start) / 60_000))
  return { minutes, within: first !== null && first - start <= H24_MS, called: first !== null }
}

/** Speed to first call for a webinar row. Leaves out persons tagged do_not_call or existing_client, and anyone with no phone. */
export function speedToFirstCall(contacts: readonly ScoreContact[], attribution: readonly ScoreAttribution[], events: readonly ScoreEvent[],
  calls: readonly CallRow[], now: Date): Speed {
  const evOf = byContact(events), callOf = byContact(calls)
  const left = { total: 0, do_not_call: 0, existing_client: 0, no_phone: 0 }
  const signup: { minutes: number; within: boolean; called: boolean }[] = [], arrival: typeof signup = []
  for (const { cards, touches } of rowPeople(contacts, attribution)) {
    const tags = new Set(cards.flatMap((c) => c.tags ?? []).map((t) => String(t).trim().toLowerCase()))
    const dnc = tags.has('do_not_call'), existing = tags.has('existing_client'), noPhone = !cards.some((c) => digits10(c.phone))
    const excluded = SPEED_EXCLUDE_TAGS.some((t) => tags.has(t)) || noPhone
    if (excluded) {
      left.total++
      if (dnc) left.do_not_call++
      if (existing) left.existing_client++
      if (noPhone) left.no_phone++
      continue
    }
    const leadTimes = cards.flatMap((c) => evOf.get(c.id) ?? []).filter((e) => e.event === 'lead').map((e) => Date.parse(e.at)).filter(Number.isFinite)
    const signupAt = leadTimes.length ? Math.min(...leadTimes) : Date.parse(touches[0].first_touch_at)
    const arrivals = touches.map((a) => Date.parse(String(a.created_at ?? ''))).filter(Number.isFinite)
    const arrivalAt = arrivals.length ? Math.min(...arrivals) : signupAt
    const times = cards.flatMap((c) => callOf.get(c.id) ?? []).map((c) => Date.parse(c.started_at)).filter(Number.isFinite)
    signup.push(clockResult(signupAt, times, now.getTime()))
    arrival.push(clockResult(arrivalAt, times, now.getTime()))
  }
  const clock = (xs: typeof signup): SpeedClock => ({
    median_minutes: median(xs.map((x) => x.minutes)),
    within_24h: xs.length ? xs.filter((x) => x.within).length / xs.length : null,
    called: xs.filter((x) => x.called).length,
  })
  return { persons: signup.length, left_out: left, from_signup: clock(signup), from_arrival: clock(arrival) }
}
