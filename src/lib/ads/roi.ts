// src/lib/ads/roi.ts
// Ads dashboard row logic and settings (Choose Your Year, Dec 15 2026). Pure functions, no I/O, no imports, so the
// harness (scripts/ads/analytics-tamper.cjs) tests them directly.
//
// Rows: H0 to H6 and W1 are the hook rows. A spend row whose ad name has no hook is "baseline" (earlier and other
// campaigns, shown by campaign_name, never added into the hook totals). A contact with no ad, or an ad name with no
// hook, is "organic" (Hub leads, file 003). q1, q2 and qualifiers are never read here.

export const HOOK_ROWS = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'W1'] as const
export type HookRow = (typeof HOOK_ROWS)[number]
export type AdsRow = HookRow | 'organic' | 'baseline'

const H_TOKEN = /^H[0-6]$/
const tokens = (s: string | null | undefined): string[] =>
  (s ?? '').split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toUpperCase())

/**
 * The row for an ad name (and its ad set name). W1 wins when either name has a W1 token; otherwise the first H0 to H6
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
  leads_reported: number | string
}

export interface Line {
  spend: number
  impressions: number
  link_clicks: number
  leads_reported: number
  link_ctr: number | null
  cpm: number | null
  cost_per_lead: number | null
}

const n0 = (v: unknown) => { const x = Number(v ?? 0); return Number.isFinite(x) ? x : 0 }
const empty = () => ({ spend: 0, impressions: 0, link_clicks: 0, leads_reported: 0 })
type Sums = ReturnType<typeof empty>
function add(s: Sums, r: SpendLike) {
  s.spend += n0(r.spend); s.impressions += n0(r.impressions); s.link_clicks += n0(r.link_clicks); s.leads_reported += n0(r.leads_reported)
}
/** The ratios for a line: cost per lead (Meta-reported), link CTR, CPM. */
export function line(s: Sums): Line {
  const spend = Math.round(s.spend * 100) / 100
  return {
    ...s, spend,
    link_ctr: ratio(s.link_clicks, s.impressions),
    cpm: ratio(s.spend * 1000, s.impressions),
    cost_per_lead: ratio(s.spend, s.leads_reported),
  }
}

export interface SpendTables {
  hooks: (Line & { row: HookRow })[]
  totals: Line
  baseline: (Line & { campaign_name: string })[]
  baselineTotal: Line
}

/**
 * Hook rows H0 to H6 then W1 (always all eight, zeros when there is no spend), the hook totals, and the baseline by
 * campaign_name (sorted by spend), from spend rows that pass the include list. Baseline is never in the hook totals.
 */
export function spendTables(rows: readonly SpendLike[], includeList: readonly string[]): SpendTables {
  const hooks = new Map<HookRow, Sums>(HOOK_ROWS.map((h) => [h, empty()]))
  const base = new Map<string, Sums>()
  const tot = empty(), baseTot = empty()
  for (const r of rows) {
    if (!includeCampaign(r.campaign_name, includeList)) continue
    const row = rowOf(r.ad_name, r.adset_name, 'spend')
    if (row === 'baseline' || row === 'organic') {
      const k = r.campaign_name ?? '(no campaign name)'
      if (!base.has(k)) base.set(k, empty())
      add(base.get(k)!, r); add(baseTot, r)
    } else {
      add(hooks.get(row)!, r); add(tot, r)
    }
  }
  return {
    hooks: HOOK_ROWS.map((h) => ({ row: h, ...line(hooks.get(h)!) })),
    totals: line(tot),
    baseline: Array.from(base.entries()).map(([campaign_name, s]) => ({ campaign_name, ...line(s) })).sort((a, b) => b.spend - a.spend),
    baselineTotal: line(baseTot),
  }
}
