// src/lib/ads/outcomes.ts
// Outcome columns per hook, per ad and per Google keyword on the Ads page (hub-analytics inbox 011, Dec 7 2026; Cameron's
// spec relayed by Shane). Pure: no I/O, so the harness (scripts/ads/analytics-tamper.cjs) tests it directly.
//
// Ruling 4 (Cameron, Nov 30 2026): first touch, 30-day window. A person's cards are grouped with the same-person rule
// (groupPeople, on rows the route loaded; never hub_contact_facts or loadSamePerson). Their first touch is the earliest
// contact_attribution row on any of their cards. Every count below belongs to the row of that first touch, never to the
// UTM a booking happened to carry.
//
//   leads        Hub leads: registrants by THE registration rule (registrantsOf, src/lib/ads/registrations.ts): webinar
//                sources only (never a website_workbook download), staff tests left out by the same rule and
//                hub_cyy.test_emails, one person once, counted when their earliest registration falls in the range
//                and credited to that registration's hook (metadata.hook), as the scorecard credits it. Calls and
//                enrolments still follow the first touch (ruling 4), so the two can sit on different hook rows.
//   calls booked persons with a booked row in the range and inside the window after their first touch (once each)
//   enrolments   persons with an enrolled row in the range and inside the window, by the scorecard's revenue rules
//                (personRevenue: payment: rows first, one external_id once); a giveaway winner with no amount is left out
//   cost per call, cost per enrolment: the row's spend over that count; null (a dash) when the count is 0
//   lead-to-call calls booked over leads; 'waiting on import' when the row has spend and no Hub lead yet
//
// Google: a person whose first touch has utm_source google or adwords (case and outer spaces ignored) is a Google row,
// one per keyword (utm_term, "(no keyword)" when empty). Google rows never feed a Meta hook row or the hook Total, even
// when their utm_content looks like a hook, and their spend reads 'spend not imported' until a Google spend import exists.
//
// A Google visitor's brand (hub-analytics inbox 013) comes from their first touch's utm_campaign, before any count:
// "wnw-search-local" (WNW's final URL suffix; case and outer spaces ignored) or a WNW campaign id is WNW, left out like
// a WNW pipeline person; an NP campaign id is NP; anything else counts as NP and is counted in google_unrecognised, so a
// new campaign or a changed suffix shows. utm_campaign is read as a campaign id only when it is all digits, and spend
// never joins a visitor by utm_campaign: the join stays by keyword, NP visitors to NP spend only.
//
// Waynesville Neuro Wellness: WNW contacts live in the Neuro Progeny org. A person is WNW when any of their cards sits in
// a WNW pipeline (the Hub's own brand rule: a pipeline whose name matches "waynesville", as hub_256 decides brand). They
// are left out of every count here and counted once in wnw_left_out.
//
// Only live contacts count: archived_at and merged_into_id both null. Counts only leave this file; never q1 or q2.
import { groupPeople } from '@/lib/contacts/same-person'
import {
  HOOK_ROWS, countsCampaign, inWindow, isGiveawayWinner, personHook, personRevenue,
  type CampaignLists, type HookRow, type ScoreEvent,
} from '@/lib/ads/roi'
import { registrantsOf, registrationBefore, type RegistrationRow } from '@/lib/ads/registrations'

export const WAITING_ON_IMPORT = 'waiting on import'
export const SPEND_NOT_IMPORTED = 'spend not imported'
export const NO_KEYWORD = '(no keyword)'
/** utm_source values that mark a Google Ads visitor, compared lower-cased and trimmed */
export const GOOGLE_SOURCES: readonly string[] = ['google', 'adwords']
/** a WNW pipeline: its name matches this (hub_256's brand rule) */
export const WNW_PIPELINE = /waynesville/i

export interface OutcomeContact {
  id: string; email?: string | null; phone?: string | null; custom_fields?: unknown; tags?: string[] | null
  archived_at?: string | null; merged_into_id?: string | null
}
export interface OutcomeAttribution {
  contact_id: string; first_touch_at: string
  ad_id?: string | null; ad_name?: string | null; adset_name?: string | null; campaign_name?: string | null
  utm_source?: string | null; utm_content?: string | null; utm_term?: string | null; utm_campaign?: string | null
}
export interface OutcomeRange {
  /** inclusive start, ISO instant */
  from: string
  /** exclusive end, ISO instant; null: no end */
  to: string | null
  /** hub_ads.attribution_window_days */
  windowDays: number
}
export interface Counts { leads: number; calls: number; enrolments: number }
export interface OutcomeTables {
  byHook: Record<HookRow | 'organic', Counts>
  /** keyed by the first touch's ad_id */
  byAd: Record<string, Counts>
  google: ({ keyword: string } & Counts)[]
  wnw_left_out: number
  /** NP-counted Google visitors whose utm_campaign is neither WNW's nor a known campaign id */
  google_unrecognised: number
}

const zero = (): Counts => ({ leads: 0, calls: 0, enrolments: 0 })
const inRange = (at: string, r: OutcomeRange) => {
  const t = Date.parse(at)
  return Number.isFinite(t) && t >= Date.parse(r.from) && (r.to === null || t < Date.parse(r.to))
}

/** WNW's Google final URL suffix sets utm_campaign to this (coordinator, Dec 10 2026). */
export const WNW_UTM_CAMPAIGN = 'wnw-search-local'
/** The Google campaign ids known on Dec 10 2026 (NP 24598383741, WNW 24598506432); ids on spend rows add to these. */
export const GOOGLE_CAMPAIGN_IDS: { np: readonly string[]; wnw: readonly string[] } = { np: ['24598383741'], wnw: ['24598506432'] }
export interface GoogleCampaignIds { np: ReadonlySet<string>; wnw: ReadonlySet<string> }
export const defaultCampaignIds = (): GoogleCampaignIds => ({ np: new Set(GOOGLE_CAMPAIGN_IDS.np), wnw: new Set(GOOGLE_CAMPAIGN_IDS.wnw) })

/** A Google visitor's brand from their first-touch utm_campaign. A campaign id is trusted only when it is all digits. */
export function googleBrandOf(utmCampaign: unknown, ids: GoogleCampaignIds): 'np' | 'wnw' | 'unrecognised' {
  const v = String(utmCampaign ?? '').trim()
  if (v.toLowerCase() === WNW_UTM_CAMPAIGN) return 'wnw'
  if (/^\d+$/.test(v)) {
    if (ids.wnw.has(v)) return 'wnw'
    if (ids.np.has(v)) return 'np'
  }
  return 'unrecognised'
}

/** True when the first touch is a Google Ads visit (utm_source google or adwords). */
export const isGoogle = (a: Pick<OutcomeAttribution, 'utm_source'> | null | undefined): boolean =>
  !!a && GOOGLE_SOURCES.includes(String(a.utm_source ?? '').trim().toLowerCase())

/** The keyword row of a Google first touch. */
export const keywordOf = (a: Pick<OutcomeAttribution, 'utm_term'>): string => String(a.utm_term ?? '').trim() || NO_KEYWORD

const metaOf = (r: RegistrationRow): Record<string, unknown> =>
  (r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? r.metadata : {}) as Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null)

/** The hook row a registration is credited to: metadata.hook when it is a hook row, else rowOf on its ad name or utm_content. */
export function registrationHook(r: RegistrationRow): HookRow | 'organic' {
  const m = metaOf(r)
  const h = String(m.hook ?? '').trim().toUpperCase()
  if ((HOOK_ROWS as readonly string[]).includes(h)) return h as HookRow
  return personHook({ ad_name: str(m.ad_name), adset_name: str(m.adset_name), utm_content: str(m.utm_content) })
}

/** An event row as the route reads it: a lead row is also a registration record (source and metadata). */
export type OutcomeEvent = ScoreEvent & { source?: string | null }

export function outcomeTables(contacts: readonly OutcomeContact[], attribution: readonly OutcomeAttribution[],
  events: readonly OutcomeEvent[], wnwContactIds: ReadonlySet<string>, lists: CampaignLists, range: OutcomeRange,
  reg: { testEmails?: readonly string[] } = {}, googleIds: GoogleCampaignIds = defaultCampaignIds()): OutcomeTables {
  const byHook = Object.fromEntries([...HOOK_ROWS, 'organic'].map((h) => [h, zero()])) as Record<HookRow | 'organic', Counts>
  const byAd: Record<string, Counts> = {}
  const google = new Map<string, Counts>()
  let wnw = 0, unrecognised = 0
  const attrOf = new Map<string, OutcomeAttribution[]>()
  for (const a of attribution) { const l = attrOf.get(a.contact_id) ?? []; l.push(a); attrOf.set(a.contact_id, l) }
  const evOf = new Map<string, OutcomeEvent[]>()
  for (const e of events) { const l = evOf.get(e.contact_id) ?? []; l.push(e); evOf.set(e.contact_id, l) }

  const live = contacts.filter((c) => c.archived_at == null && c.merged_into_id == null)
  for (const g of groupPeople(live.slice())) {
    if (g.some((c) => wnwContactIds.has(c.id))) { wnw++; continue }
    const evs = g.flatMap((c) => evOf.get(c.id) ?? [])
    const first = g.flatMap((c) => attrOf.get(c.id) ?? [])
      .sort((a, b) => Date.parse(a.first_touch_at) - Date.parse(b.first_touch_at))[0]
    // a Google visitor's brand, before any count: WNW is left out like a WNW pipeline person
    if (first && isGoogle(first)) {
      const brand = googleBrandOf(first.utm_campaign, googleIds)
      if (brand === 'wnw') { wnw++; continue }
      if (brand === 'unrecognised') unrecognised++
    }
    // a first touch from a campaign the lists leave out is left out, as its spend is
    if (first && first.campaign_name && !countsCampaign(first.campaign_name, lists)) continue
    const leadsAt = evs.filter((e) => e.event === 'lead').map((e) => e.at).sort((a, b) => Date.parse(a) - Date.parse(b))
    // the window starts at the first touch; with no attribution row, at the person's earliest lead row
    const start = first?.first_touch_at ?? leadsAt[0]
    if (!start) continue
    const counted = (kind: string) => evs.filter((e) => e.event === kind && inRange(e.at, range) && inWindow(e.at, start, range.windowDays))
    // the Hub lead: the person's earliest counted registration (registrantsOf), when it falls in the range
    const regRows = evs.filter((e) => e.event === 'lead').map((e) => ({ ...e, source: String(e.source ?? '') }) as RegistrationRow)
    let credited: RegistrationRow | null = null
    registrantsOf(regRows, g, { testEmails: reg.testEmails }).forEach((r) => { if (!credited || registrationBefore(r, credited)) credited = r })
    const lead = !!credited && inRange((credited as RegistrationRow).at, range)
    const call = counted('booked').length > 0
    const enrolled = counted('enrolled')
    const value = personRevenue(enrolled)
    const winnerFree = isGiveawayWinner(g.flatMap((c) => c.tags ?? [])) && !(value !== null && value > 0)
    const enrol = enrolled.length > 0 && !winnerFree
    if (!lead && !call && !enrol) continue
    const into = (c: Counts, withLead = true) => { if (lead && withLead) c.leads++; if (call) c.calls++; if (enrol) c.enrolments++ }
    if (isGoogle(first)) {
      const k = keywordOf(first!)
      if (!google.has(k)) google.set(k, zero())
      into(google.get(k)!)
      continue
    }
    // calls and enrolments to the first-touch row; the Hub lead to the row of the earliest registration
    const touchRow = first ? personHook(first) : 'organic'
    const leadRow = credited ? registrationHook(credited) : touchRow
    into(byHook[touchRow], leadRow === touchRow)
    if (lead && leadRow !== touchRow) byHook[leadRow].leads++
    const ad = String(first?.ad_id ?? '').trim()
    if (ad) into((byAd[ad] ??= zero()))
  }
  return {
    byHook, byAd,
    google: Array.from(google, ([keyword, c]) => ({ keyword, ...c })).sort((a, b) => b.leads - a.leads || a.keyword.localeCompare(b.keyword)),
    wnw_left_out: wnw,
    google_unrecognised: unrecognised,
  }
}

export interface OutcomeCells {
  calls: number
  cost_per_call: number | null | typeof SPEND_NOT_IMPORTED
  enrolments: number
  cost_per_enrolment: number | null | typeof SPEND_NOT_IMPORTED
  lead_to_call: number | null | typeof WAITING_ON_IMPORT
  /** Hub leads (the divisor of lead-to-call) */
  hub_leads: number
}

/**
 * The five cells for one row. spend: the row's spend in the range; null for organic (counts only, no cost columns);
 * 'not imported' for a Google row. Costs divide by calls or enrolments, never by leads.
 */
export function outcomeCells(c: Counts, spend: number | null | 'not imported'): OutcomeCells {
  // its own division: a 0 divisor is null (a dash), never Infinity or 0
  const per = (n: number, d: number) => (d > 0 && Number.isFinite(n) ? Math.round((n / d) * 10000) / 10000 : null)
  const cost = (d: number) => (spend === 'not imported' ? SPEND_NOT_IMPORTED : spend === null ? null : per(spend, d))
  const waiting = typeof spend === 'number' && spend > 0 && c.leads === 0
  return {
    calls: c.calls, cost_per_call: cost(c.calls), enrolments: c.enrolments, cost_per_enrolment: cost(c.enrolments),
    lead_to_call: waiting ? WAITING_ON_IMPORT : per(c.calls, c.leads), hub_leads: c.leads,
  }
}

/** The hook Total: the hook rows summed, never organic and never a Google row. */
export function hookTotal(t: OutcomeTables): Counts {
  const s = zero()
  for (const h of HOOK_ROWS) { s.leads += t.byHook[h].leads; s.calls += t.byHook[h].calls; s.enrolments += t.byHook[h].enrolments }
  return s
}

// ── Google Ads spend on the keyword rows (hub-analytics inbox 012 Part B) ─────────────────────────────────────────────
// ad_spend_daily rows of platform 'google' (src/lib/ads/google-spend.ts), ad_id <customer>:<ad group>:<criterion> or
// <customer>:campaign:<campaign>. The customer id says the brand (hub_ads.google_customer_brands, else the two env ids):
// only NP spend joins the Neuro Progeny keyword rows; WNW spend is a total shown apart, never in these tables.
// The join is on the keyword text, case and outer spaces ignored; spend with no Hub keyword row is a line of its own.

export type Brand = 'np' | 'wnw'
const ids = (v: unknown) => String(v ?? '').replace(/\D/g, '')

/** The brand of each Google customer id: the stored map when it has entries, else NP and WNW from the env ids. */
export function brandMap(stored: Record<string, Brand> | null | undefined, npId: string | null | undefined, wnwId: string | null | undefined): Record<string, Brand> {
  if (stored && Object.keys(stored).length) return { ...stored }
  const out: Record<string, Brand> = {}
  if (ids(npId)) out[ids(npId)] = 'np'
  if (ids(wnwId)) out[ids(wnwId)] = 'wnw'
  return out
}

export interface GoogleSpendLine { ad_id: string; ad_name: string | null; campaign_id?: string | null; spend: number | string; impressions: number | string; clicks: number | string }

/** The known campaign ids plus every campaign id on the range's Google spend rows, by the brand of their customer id. */
export function campaignIdsOf(spend: readonly GoogleSpendLine[], brands: Record<string, Brand>): GoogleCampaignIds {
  const np = new Set(GOOGLE_CAMPAIGN_IDS.np), wnw = new Set(GOOGLE_CAMPAIGN_IDS.wnw)
  for (const r of spend) {
    const id = String(r.campaign_id ?? '').trim()
    if (!/^\d+$/.test(id)) continue
    const b = brands[String(r.ad_id ?? '').split(':')[0]]
    if (b === 'np') np.add(id)
    else if (b === 'wnw') wnw.add(id)
  }
  return { np, wnw }
}
export interface GoogleRow extends Counts { keyword: string; spend: number; impressions: number; clicks: number }
export interface GoogleJoin {
  rows: GoogleRow[]
  /** NP Google spend rows exist for the range */
  imported: boolean
  np_spend: number
  wnw_spend: number
  /** spend on a customer id with no brand */
  other_spend: number
}

const keyOf = (v: unknown) => String(v ?? '').trim().toLowerCase()
const cents = (x: number) => Math.round(x * 100) / 100
const num0 = (v: unknown) => { const x = Number(v ?? 0); return Number.isFinite(x) ? x : 0 }

export function joinGoogle(spend: readonly GoogleSpendLine[], brands: Record<string, Brand>, hub: readonly ({ keyword: string } & Counts)[]): GoogleJoin {
  const rows = new Map<string, GoogleRow>()
  for (const h of hub) rows.set(keyOf(h.keyword), { keyword: h.keyword, leads: h.leads, calls: h.calls, enrolments: h.enrolments, spend: 0, impressions: 0, clicks: 0 })
  let np = 0, wnw = 0, other = 0, npRows = 0
  for (const r of spend) {
    const sp = num0(r.spend)
    const b = brands[String(r.ad_id ?? '').split(':')[0]]
    if (b === 'wnw') { wnw += sp; continue }
    if (b !== 'np') { other += sp; continue }
    np += sp; npRows++
    const kw = String(r.ad_name ?? '').trim() || NO_KEYWORD
    const k = keyOf(kw)
    if (!rows.has(k)) rows.set(k, { keyword: kw, leads: 0, calls: 0, enrolments: 0, spend: 0, impressions: 0, clicks: 0 })
    const row = rows.get(k)!
    row.spend += sp; row.impressions += num0(r.impressions); row.clicks += num0(r.clicks)
  }
  return {
    rows: Array.from(rows.values()).map((r) => ({ ...r, spend: cents(r.spend) }))
      .sort((a, b) => b.leads - a.leads || b.spend - a.spend || a.keyword.localeCompare(b.keyword)),
    imported: npRows > 0, np_spend: cents(np), wnw_spend: cents(wnw), other_spend: cents(other),
  }
}

export interface GoogleCells extends OutcomeCells {
  keyword: string; leads: number
  spend: number | typeof SPEND_NOT_IMPORTED; impressions: number | typeof SPEND_NOT_IMPORTED; clicks: number | typeof SPEND_NOT_IMPORTED
  ctr: number | null | typeof SPEND_NOT_IMPORTED; cost_per_lead: number | null | typeof SPEND_NOT_IMPORTED
}

/** One Google keyword row's cells: spend and costs once NP Google spend exists for the range, else spend not imported. */
export function googleCells(r: GoogleRow, imported: boolean): GoogleCells {
  const per = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 10000) / 10000 : null)
  const ni = SPEND_NOT_IMPORTED
  return {
    keyword: r.keyword, leads: r.leads, ...outcomeCells(r, imported ? r.spend : 'not imported'),
    spend: imported ? r.spend : ni, impressions: imported ? r.impressions : ni, clicks: imported ? r.clicks : ni,
    ctr: imported ? per(r.clicks, r.impressions) : ni, cost_per_lead: imported ? per(r.spend, r.leads) : ni,
  }
}
