// src/lib/campaigns/campaigns.ts
// Campaigns as records (hub_271, hub-analytics inbox 016). One row of public.hub_campaigns per campaign (a webinar
// today). This file is the ONE place that decides which campaign a sign-up belongs to, and what the dashboards call the
// current campaign.
//
// FALLBACK (inbox 016 B3, live lead paths): every function that touches the database NEVER throws and NEVER drops a
// sign-up. When the table is missing, unreadable, switched off (org_settings hub_campaigns {"enabled": false}, the kill
// switch) or empty, or when Dec 15 is the only campaign not completed, a sign-up nobody owns is DEFAULT_CAMPAIGN: Choose
// Your Year Dec 15, settings key hub_cyy, pipeline-cyy-dec15. Once another campaign runs beside it, a sign-up that
// matches none or more than one is UNASSIGNED instead (inbox 019 point 4), and so is one that names another workshop.
//
// Routing facts stay in each campaign's own org_settings key (hub_cyy-shaped): workshop_date (else the event's New York
// date), meeting_id (Zoom), meta_form_ids (Meta instant forms), klaviyo_list_ids. Order: an explicit campaign_key, then
// the sign-up's cyy_workshop date, then utm_campaign, then a form, meeting or list id (inbox 020). The shared Klaviyo
// list Ry8nWX never identifies a workshop. Two matches in the deciding step: nobody is guessed.
import type { SupabaseClient } from '@supabase/supabase-js'
import { PIPELINE_ID, SETTINGS_KEY, KLAVIYO_LIST_ID } from '@/lib/ads/contract'
import { UNASSIGNED_KEY } from '@/lib/campaigns/active'

export type CampaignStatus = 'planned' | 'active' | 'completed'

export interface Campaign {
  key: string
  label: string
  kind: 'webinar'
  pipelineKey: string
  settingsKey: string
  /** first day of the ad spend window (New York date); null: no start boundary (Dec 15, today's rule) */
  adStart: string | null
  /** last day of the ad spend window; null: the event's New York date */
  adEnd: string | null
  eventAt: string | null
  status: CampaignStatus
  showRateTarget: number
  /** the scorecard entry frozen when the campaign was completed; null until then */
  snapshot: unknown | null
  frozenAt: string | null
  completedAt: string | null
}

/** Choose Your Year, Dec 15: the same values as the WEBINARS entry in roi.ts (a harness check keeps the two equal). */
export const DEFAULT_CAMPAIGN: Campaign = {
  key: 'cyy_dec15', label: 'Choose Your Year, Dec 15', kind: 'webinar', pipelineKey: PIPELINE_ID, settingsKey: SETTINGS_KEY,
  adStart: null, adEnd: null, eventAt: null, status: 'active', showRateTarget: 0.4, snapshot: null, frozenAt: null, completedAt: null,
}

/** org_settings key holding the kill switch: { "enabled": false } sends every path back to hub_cyy and Dec 15. */
export const CAMPAIGNS_SETTING = 'hub_campaigns'

export type ListSource = 'table' | 'fallback'
export interface CampaignList { campaigns: Campaign[]; source: ListSource; reason: string }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

/** Pure: one hub_campaigns row as a Campaign; null when it is not usable (a bad row is skipped, never guessed). */
export function rowToCampaign(r: unknown): Campaign | null {
  if (!isObj(r)) return null
  const key = str(r.key), label = str(r.label), pipelineKey = str(r.pipeline_key), settingsKey = str(r.settings_key)
  const status = r.status
  if (!key || !label || !pipelineKey || !settingsKey) return null
  if (status !== 'planned' && status !== 'active' && status !== 'completed') return null
  const target = Number(r.show_rate_target)
  return {
    key, label, kind: 'webinar', pipelineKey, settingsKey,
    adStart: str(r.ad_start), adEnd: str(r.ad_end), eventAt: str(r.event_at), status,
    showRateTarget: Number.isFinite(target) && target >= 0 && target <= 1 ? target : DEFAULT_CAMPAIGN.showRateTarget,
    snapshot: isObj(r.snapshot) ? r.snapshot : null, frozenAt: str(r.frozen_at), completedAt: str(r.completed_at),
  }
}

const FALLBACK = (reason: string): CampaignList => ({ campaigns: [DEFAULT_CAMPAIGN], source: 'fallback', reason })

/** Pure: whether the kill switch value switches campaigns off. Only an explicit false does; anything else is on. */
export const campaignsDisabled = (v: unknown): boolean => isObj(v) && v.enabled === false

/**
 * The org's campaigns, or the fallback list. Never throws. A missing table (42P01 or PostgREST's schema cache miss), any
 * read error, the kill switch, an empty table and a table with no usable row are all the fallback, each with its reason.
 */
export async function loadCampaigns(db: SupabaseClient, orgId: string): Promise<CampaignList> {
  try {
    const [sw, rows] = await Promise.all([
      db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', CAMPAIGNS_SETTING).maybeSingle(),
      db.from('hub_campaigns').select('*').eq('org_id', orgId).order('event_at', { ascending: true }),
    ])
    if (!sw.error && campaignsDisabled((sw.data as any)?.setting_value)) return FALLBACK('kill_switch')
    if (rows.error) return FALLBACK(rows.error.code === '42P01' || rows.error.code === 'PGRST205' ? 'table_missing' : 'read_error')
    const list = ((rows.data ?? []) as unknown[]).map(rowToCampaign).filter((c): c is Campaign => !!c)
    if (!list.length) return FALLBACK('no_rows')
    return { campaigns: list, source: 'table', reason: 'table' }
  } catch {
    return FALLBACK('read_error')
  }
}

/** What a sign-up carries that names its campaign. Every field is optional. */
export interface CampaignHint {
  campaignKey?: string | null
  /** the sign-up page's cyy_workshop: the workshop date, YYYY-MM-DD */
  workshop?: string | null
  utmCampaign?: string | null
  /** Meta instant form id */
  formId?: string | null
  /** Zoom meeting id, digits */
  meetingId?: string | null
  /** Klaviyo list id */
  listId?: string | null
}

const lower = (v: unknown) => String(v ?? '').trim().toLowerCase()
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => lower(x)).filter(Boolean) : [])
/** Dec 15's workshop date when its settings do not name one (hub_cyy is never edited). */
export const FIRST_WORKSHOP_DATE = '2026-12-15'
export const workshopDay = (v: unknown): string => /^\d{4}-\d{2}-\d{2}/.exec(lower(v))?.[0] ?? ''
const nyDate = (iso: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)) : '')

/** The workshop date a campaign answers to. */
export function workshopDateOf(c: Campaign, settings: unknown): string {
  return workshopDay(isObj(settings) ? settings.workshop_date : null) || (c.key === DEFAULT_CAMPAIGN.key ? FIRST_WORKSHOP_DATE : nyDate(c.eventAt))
}

/** Pure: the campaigns this hint names: the first step (key, workshop, utm, ids) that names any decides. */
export function matches(list: readonly Campaign[], settingsByKey: Readonly<Record<string, unknown>>, hint: CampaignHint): Campaign[] {
  const s = (c: Campaign) => (isObj(settingsByKey[c.settingsKey]) ? (settingsByKey[c.settingsKey] as Record<string, unknown>) : {})
  const listId = lower(hint.listId) === lower(KLAVIYO_LIST_ID) ? '' : lower(hint.listId)
  const steps: ((c: Campaign) => boolean)[] = [
    (c) => lower(hint.campaignKey) === c.key,
    (c) => !!workshopDay(hint.workshop) && workshopDateOf(c, s(c)) === workshopDay(hint.workshop),
    (c) => lower(hint.utmCampaign) === c.key,
    (c) => (!!lower(hint.formId) && listOf(s(c).meta_form_ids).includes(lower(hint.formId)))
      || (!!lower(hint.meetingId) && lower(s(c).meeting_id) === lower(hint.meetingId))
      || (!!listId && listOf(s(c).klaviyo_list_ids).includes(listId)),
  ]
  for (const step of steps) {
    const hit = list.filter(step)
    if (hit.length) return hit
  }
  return []
}

export interface Resolved { campaign: Campaign; source: ListSource; reason: string; /** why it is unassigned */ why?: string }

/** The table's own row for the default campaign when there is one, else the constant. */
const defaultOf = (list: readonly Campaign[]): Campaign => list.find((c) => c.key === DEFAULT_CAMPAIGN.key) ?? DEFAULT_CAMPAIGN

/** Not a row: where a sign-up goes when it cannot be placed. Dec 15's settings and pipeline are read, never written to. */
export const UNASSIGNED_CAMPAIGN: Campaign = { ...DEFAULT_CAMPAIGN, key: UNASSIGNED_KEY, label: 'Unassigned', status: 'planned' }

/** Pure: whether the sign-up itself says it is a workshop other than Dec 15's. */
export function namesAnother(hint: CampaignHint): boolean {
  const w = workshopDay(hint.workshop), u = lower(hint.utmCampaign)
  if (w) return w !== FIRST_WORKSHOP_DATE
  return u.startsWith('cyy_') && u !== DEFAULT_CAMPAIGN.key
}

/** Pure: the decision. One match is it. Otherwise Dec 15 only while it is the only campaign not completed. */
export function pickCampaign(list: readonly Campaign[], settingsByKey: Readonly<Record<string, unknown>>, hint: CampaignHint): { campaign: Campaign; reason: string; why?: string } {
  const hit = matches(list, settingsByKey, hint)
  if (hit.length === 1) return { campaign: hit[0], reason: 'matched' }
  const why = hit.length ? 'ambiguous' : lower(hint.workshop) || lower(hint.utmCampaign) || lower(hint.campaignKey) || lower(hint.formId) || lower(hint.meetingId) ? 'no_match' : 'no_hint'
  const open = list.filter((c) => c.status !== 'completed')
  const alone = open.length === 1 && open[0].key === DEFAULT_CAMPAIGN.key
  if (alone && !namesAnother(hint)) return { campaign: defaultOf(list), reason: why }
  return { campaign: UNASSIGNED_CAMPAIGN, reason: 'unassigned', why }
}

/** With the campaigns unreadable or switched off: Dec 15, unless the sign-up says it is another workshop. */
const fallbackPick = (hint: CampaignHint, reason: string): Resolved => (namesAnother(hint)
  ? { campaign: UNASSIGNED_CAMPAIGN, source: 'fallback', reason: 'unassigned', why: reason }
  : { campaign: DEFAULT_CAMPAIGN, source: 'fallback', reason })

/** The campaign a sign-up belongs to. Never throws, never drops a sign-up. */
export async function resolveCampaign(db: SupabaseClient, orgId: string, hint: CampaignHint = {}): Promise<Resolved> {
  const l = await loadCampaigns(db, orgId)
  if (l.source === 'fallback') return fallbackPick(hint, l.reason)
  try {
    const keys = l.campaigns.map((c) => c.settingsKey)
    const { data, error } = await db.from('org_settings').select('setting_key, setting_value').eq('org_id', orgId).in('setting_key', keys)
    if (error) return fallbackPick(hint, 'settings_read_error')
    const byKey: Record<string, unknown> = {}
    for (const r of (data ?? []) as { setting_key: string; setting_value: unknown }[]) byKey[r.setting_key] = r.setting_value
    return { ...pickCampaign(l.campaigns, byKey, hint), source: 'table' }
  } catch {
    return fallbackPick(hint, 'settings_read_error')
  }
}

/** The campaigns whose settings the scheduled pulls (Zoom, Meta) read: every one that is not completed, default first. */
export function pullCampaigns(list: readonly Campaign[]): Campaign[] {
  const live = list.filter((c) => c.status !== 'completed')
  const base = live.length ? live : [defaultOf(list)]
  return [...base].sort((a, b) => (a.key === DEFAULT_CAMPAIGN.key ? -1 : b.key === DEFAULT_CAMPAIGN.key ? 1 : a.key.localeCompare(b.key)))
}

// ── which campaign the dashboards show ──────────────────────────────────────────────────────────────────────────

const at = (c: Campaign) => (c.eventAt ? Date.parse(c.eventAt) : NaN)

/**
 * Pure: the current campaign: the active one whose event is nearest to now; with none active, the most recent
 * completed one; with none of those, the nearest planned one; with nothing, the default.
 */
export function currentCampaign(list: readonly Campaign[], now: Date): Campaign {
  const dist = (c: Campaign) => (Number.isFinite(at(c)) ? Math.abs(at(c) - now.getTime()) : Infinity)
  const byDist = (xs: Campaign[]) => [...xs].sort((a, b) => dist(a) - dist(b) || a.key.localeCompare(b.key))[0]
  const active = list.filter((c) => c.status === 'active')
  if (active.length) return byDist(active)
  const done = list.filter((c) => c.status === 'completed').sort((a, b) => (Number.isFinite(at(b)) ? at(b) : -Infinity) - (Number.isFinite(at(a)) ? at(a) : -Infinity))
  if (done.length) return done[0]
  const planned = list.filter((c) => c.status === 'planned')
  if (planned.length) return byDist(planned)
  return defaultOf(list)
}

/** The dropdown's "All campaigns" value. */
export const ALL_CAMPAIGNS = 'all'

/** Pure: the dropdown order: newest event first. */
export function dropdownOrder(list: readonly Campaign[]): Campaign[] {
  const t = (c: Campaign) => (Number.isFinite(at(c)) ? at(c) : 0)
  return [...list].sort((a, b) => t(b) - t(a) || a.key.localeCompare(b.key))
}

/** Pure: what a dashboard shows: the named campaign, "all", or (nothing named) "all" when more than one is active. */
export function chooseView(list: readonly Campaign[], asked: string | null | undefined, now: Date): string {
  const k = lower(asked)
  if (list.length > 1 && k === ALL_CAMPAIGNS) return ALL_CAMPAIGNS
  if (k && list.some((c) => c.key === k)) return k
  return list.filter((c) => c.status === 'active').length > 1 ? ALL_CAMPAIGNS : currentCampaign(list, now).key
}

/** Pure: the campaign a ?campaign= value names; an unknown or missing value is the current campaign. */
export function chooseCampaign(list: readonly Campaign[], asked: string | null | undefined, now: Date): Campaign {
  const k = lower(asked)
  return (k && list.find((c) => c.key === k)) || currentCampaign(list, now)
}

/** Pure: the campaigns a ?compare=a,b,c value names, in the order given, each once; unknown keys are dropped. */
export function chooseCompare(list: readonly Campaign[], asked: string | null | undefined): Campaign[] {
  const seen = new Set<string>(), out: Campaign[] = []
  for (const k of String(asked ?? '').split(',').map(lower).filter(Boolean)) {
    const c = list.find((x) => x.key === k)
    if (c && !seen.has(c.key)) { seen.add(c.key); out.push(c) }
  }
  return out
}

// ── spend window ────────────────────────────────────────────────────────────────────────────────────────────────

/** Pure: a campaign's spend window as New York dates: from its ad start (null: no start) to its ad end, else the event date. */
export function spendWindow(c: Campaign, eventDate: string): { from: string | null; to: string } {
  return { from: c.adStart, to: c.adEnd ?? eventDate }
}

export const CAMPAIGN_KEY = /^[a-z0-9][a-z0-9_]{1,62}$/
/** Keys a campaign may not take. */
export const RESERVED_KEYS: readonly string[] = [UNASSIGNED_KEY, ALL_CAMPAIGNS]
