// src/lib/ads/roi.ts
// Ads dashboard row logic and settings (Choose Your Year, Dec 15 2026). Pure functions, no I/O, so the harness
// (scripts/ads/analytics-tamper.cjs) tests them directly. The one import is the pure same-person rule (groupPeople).
//
// Rows: H0 to H6 and W1 are the hook rows. A spend row whose ad name has no hook is "baseline" (earlier and other
// campaigns, shown by campaign_name, never added into the hook totals). A contact with no ad, or an ad name with no
// hook, is "organic".
//
// PRIVACY: the webinar scorecard (end of this file) reads the q2 tags (q2:ready-now, q2:in-the-next-few-months) only
// to count qualified leads inside the Hub. q1, q2, qualifiers and the q tags are never sent anywhere from this file
// or from /api/analytics/ads: no Meta call, no audience, no export.
import { groupPeople } from '@/lib/contacts/same-person'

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
}
export const WEBINARS: readonly Webinar[] = [
  { key: 'cyy_dec15', label: 'Choose Your Year, Dec 15', pipelineKey: 'pipeline-cyy-dec15', settingsKey: 'hub_cyy', showRateTarget: 0.4 },
]

/** contact_attribution.source values that make a registrant. university and participant_import never do. */
export const ROW_SOURCES: readonly string[] = ['klaviyo_cyy', 'zoom_direct', 'meta_lead_form', 'live_page']
/** Qualified leads (PROPOSED, waits on Cameron): attended AND one of these q2 tags (contract v2 section 8 slugs). */
export const QUALIFIED_TAGS: readonly string[] = ['q2:ready-now', 'q2:in-the-next-few-months']
/** The ad_events the scorecard reads. */
export const SCORE_EVENTS = ['attended', 'booked', 'held', 'enrolled'] as const
const DAY_MS = 86_400_000

export interface ScoreContact { id: string; email?: string | null; phone?: string | null; custom_fields?: unknown; tags?: string[] | null }
export interface ScoreAttribution {
  contact_id: string; source: string; first_touch_at: string
  ad_name?: string | null; adset_name?: string | null; utm_content?: string | null
}
export interface ScoreEvent { contact_id: string; event: string; at: string }
export interface DatedSpend extends SpendLike { date: string }

export const inWebinarRow = (source: string | null | undefined): boolean => ROW_SOURCES.includes(String(source ?? ''))

/** An event counts when it is at or before first touch plus the window (hub_ads.attribution_window_days). The boundary instant counts. */
export function inWindow(at: string, firstTouch: string, days: number): boolean {
  return Date.parse(at) <= Date.parse(firstTouch) + days * DAY_MS
}

/** PROPOSED (waits on Cameron): attended AND answered Ready now or In the next few months. */
export function isQualified(attended: boolean, tags: readonly string[]): boolean {
  return attended && tags.some((t) => QUALIFIED_TAGS.includes(String(t).trim().toLowerCase()))
}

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
 * Webinar spend: rows that pass the include list, whose rowOf is H0 to H6 or W1, dated on or before lastDate (the
 * New York date of the webinar's start_at). Baseline-named rows are never in it. Independent of the page's range.
 */
export function webinarSpend(rows: readonly DatedSpend[], include: readonly string[], lastDate: string): WebinarSpend {
  const byHook = Object.fromEntries(HOOK_ROWS.map((h) => [h, 0])) as Record<HookRow, number>
  let total = 0
  for (const r of rows) {
    const row = rowOf(r.ad_name, r.adset_name, 'spend')
    if (!(r.date <= lastDate && includeCampaign(r.campaign_name, include) && row !== 'baseline' && row !== 'organic')) continue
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
}

interface Person { hook: HookRow | 'organic'; attended: boolean; qualified: boolean; inside: Record<'booked' | 'held' | 'enrolled', boolean>; outside: Record<'booked' | 'held' | 'enrolled', boolean> }

function cols(people: readonly Person[], spend: number | null): ScoreCols {
  const c = (f: (p: Person) => boolean) => people.filter(f).length
  const registrants = people.length, attendees = c((p) => p.attended), booked = c((p) => p.inside.booked)
  const held = c((p) => p.inside.held), buyers = c((p) => p.inside.enrolled)
  return {
    registrants, attendees, show_rate: ratio(attendees, registrants), qualified: c((p) => p.qualified),
    booked, held, close_rate: closeRate(buyers, held), buyers,
    spend, cost_per_booked_call: spend === null ? null : ratio(spend, booked),
    outside: { booked: c((p) => !p.inside.booked && p.outside.booked), held: c((p) => !p.inside.held && p.outside.held), buyers: c((p) => !p.inside.enrolled && p.outside.enrolled) },
  }
}

export interface Scorecard { row: ScoreCols; hooks: (ScoreCols & { hook: HookRow | 'organic' })[] }

/**
 * The eight columns for one webinar, and the same per hook (H0 to H6, W1, organic; they add up to the row for every
 * count). contacts are every contact with a card in the webinar's pipeline; attribution and events are theirs.
 * A person is in the row when one of their cards has an attribution row from ROW_SOURCES. One person counts once:
 * cards are grouped with the same-person rule (groupPeople, on these rows only). Their first touch is the earliest
 * first_touch_at among those attribution rows, their hook comes from that row, their events are all their cards'
 * events and their tags all their cards' tags.
 */
export function scorecard(contacts: readonly ScoreContact[], attribution: readonly ScoreAttribution[], events: readonly ScoreEvent[],
  windowDays: number, spend: WebinarSpend): Scorecard {
  const attrOf = new Map(attribution.map((a) => [a.contact_id, a]))
  const evOf = new Map<string, ScoreEvent[]>()
  for (const e of events) evOf.set(e.contact_id, [...(evOf.get(e.contact_id) ?? []), e])
  const groups = groupPeople([...contacts])

  const people: Person[] = []
  for (const g of groups) {
    const touches = g.map((c) => attrOf.get(c.id)).filter((a): a is ScoreAttribution => !!a && inWebinarRow(a.source))
      .sort((a, b) => Date.parse(a.first_touch_at) - Date.parse(b.first_touch_at))
    if (!touches.length) continue
    const first = touches[0]
    const evs = g.flatMap((c) => evOf.get(c.id) ?? [])
    const tags = g.flatMap((c) => c.tags ?? [])
    const has = (kind: string, inside: boolean) => evs.some((e) => e.event === kind && inWindow(e.at, first.first_touch_at, windowDays) === inside)
    const attended = evs.some((e) => e.event === 'attended')
    people.push({
      hook: personHook(first), attended, qualified: isQualified(attended, tags),
      inside: { booked: has('booked', true), held: has('held', true), enrolled: has('enrolled', true) },
      outside: { booked: has('booked', false), held: has('held', false), enrolled: has('enrolled', false) },
    })
  }

  const byHook = new Map<HookRow | 'organic', Person[]>([...HOOK_ROWS, 'organic' as const].map((h) => [h, []]))
  for (const p of people) byHook.get(p.hook)!.push(p)
  return {
    row: cols(people, spend.total),
    hooks: Array.from(byHook.entries()).map(([hook, list]) => ({ hook, ...cols(list, hook === 'organic' ? null : spend.byHook[hook]) })),
  }
}
