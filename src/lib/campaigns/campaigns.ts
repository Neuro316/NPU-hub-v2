// src/lib/campaigns/campaigns.ts
// Campaigns as records (hub_271, hub-analytics inbox 016). One row of public.hub_campaigns per campaign (a webinar
// today). This file is the ONE place that decides which campaign a sign-up belongs to, and what the dashboards call the
// current campaign.
//
// FALLBACK (inbox 016 B3, live lead paths): every function that touches the database NEVER throws and NEVER drops a
// sign-up. When the table is missing (hub_271 not applied yet), unreadable, switched off (org_settings hub_campaigns
// {"enabled": false}, the kill switch), has no rows, or has no row that matches the sign-up, the answer is
// DEFAULT_CAMPAIGN: Choose Your Year Dec 15, settings key hub_cyy, pipeline-cyy-dec15, exactly today's behaviour.
//
// Routing facts stay in each campaign's own org_settings key (hub_cyy-shaped): meeting_id (Zoom), meta_form_ids (Meta
// instant forms), klaviyo_list_ids (Klaviyo list ids, new). A sign-up matches a campaign by its key (campaign_key or
// utm_campaign), a form id, a Zoom meeting id or a list id. Two matches is a configuration error: nobody is guessed,
// the sign-up takes the default and the reason says "ambiguous".
import type { SupabaseClient } from '@supabase/supabase-js'
import { PIPELINE_ID, SETTINGS_KEY } from '@/lib/ads/contract'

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

/** What a sign-up carries that names its campaign. Every field is optional; none at all means the default. */
export interface CampaignHint {
  campaignKey?: string | null
  utmCampaign?: string | null
  /** Meta instant form id */
  formId?: string | null
  /** Zoom meeting id, digits */
  meetingId?: string | null
  /** Klaviyo list id */
  listId?: string | null
}

const lower = (v: unknown) => String(v ?? '').trim().toLowerCase()
const hasHint = (h: CampaignHint) => !!(lower(h.campaignKey) || lower(h.utmCampaign) || lower(h.formId) || lower(h.meetingId) || lower(h.listId))
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => lower(x)).filter(Boolean) : [])

/** Pure: the campaigns this hint names, given each campaign's settings (by settings key). */
export function matches(list: readonly Campaign[], settingsByKey: Readonly<Record<string, unknown>>, hint: CampaignHint): Campaign[] {
  return list.filter((c) => {
    const s = isObj(settingsByKey[c.settingsKey]) ? (settingsByKey[c.settingsKey] as Record<string, unknown>) : {}
    if (lower(hint.campaignKey) && lower(hint.campaignKey) === c.key) return true
    if (lower(hint.utmCampaign) && lower(hint.utmCampaign) === c.key) return true
    if (lower(hint.formId) && listOf(s.meta_form_ids).includes(lower(hint.formId))) return true
    if (lower(hint.meetingId) && lower(s.meeting_id) === lower(hint.meetingId)) return true
    if (lower(hint.listId) && listOf(s.klaviyo_list_ids).includes(lower(hint.listId))) return true
    return false
  })
}

export interface Resolved { campaign: Campaign; source: ListSource; reason: string }

/** The table's own row for the default campaign when there is one, else the constant. */
const defaultOf = (list: readonly Campaign[]): Campaign => list.find((c) => c.key === DEFAULT_CAMPAIGN.key) ?? DEFAULT_CAMPAIGN

/** Pure: the decision. One match is it; no hint, no match or more than one match is the default, with the reason. */
export function pickCampaign(list: readonly Campaign[], settingsByKey: Readonly<Record<string, unknown>>, hint: CampaignHint): { campaign: Campaign; reason: string } {
  if (!hasHint(hint)) return { campaign: defaultOf(list), reason: 'no_hint' }
  const hit = matches(list, settingsByKey, hint)
  if (hit.length === 1) return { campaign: hit[0], reason: 'matched' }
  return { campaign: defaultOf(list), reason: hit.length ? 'ambiguous' : 'no_match' }
}

/**
 * The campaign a sign-up belongs to. Never throws; every failure is the default campaign (today's behaviour). One
 * campaign in the table needs no settings read, so today's single-campaign state adds only the two reads of loadCampaigns.
 */
export async function resolveCampaign(db: SupabaseClient, orgId: string, hint: CampaignHint = {}): Promise<Resolved> {
  const l = await loadCampaigns(db, orgId)
  if (l.source === 'fallback') return { campaign: DEFAULT_CAMPAIGN, source: 'fallback', reason: l.reason }
  if (l.campaigns.length < 2 || !hasHint(hint)) return { campaign: pickCampaign(l.campaigns, {}, {}).campaign, source: 'table', reason: l.campaigns.length < 2 ? 'single' : 'no_hint' }
  try {
    const keys = l.campaigns.map((c) => c.settingsKey)
    const { data, error } = await db.from('org_settings').select('setting_key, setting_value').eq('org_id', orgId).in('setting_key', keys)
    if (error) return { campaign: DEFAULT_CAMPAIGN, source: 'fallback', reason: 'settings_read_error' }
    const byKey: Record<string, unknown> = {}
    for (const r of (data ?? []) as { setting_key: string; setting_value: unknown }[]) byKey[r.setting_key] = r.setting_value
    const p = pickCampaign(l.campaigns, byKey, hint)
    return { campaign: p.campaign, source: 'table', reason: p.reason }
  } catch {
    return { campaign: DEFAULT_CAMPAIGN, source: 'fallback', reason: 'settings_read_error' }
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

/** Pure: the dropdown order: active first (nearest event first), then planned, then completed, newest first. */
export function dropdownOrder(list: readonly Campaign[], now: Date): Campaign[] {
  const rank = { active: 0, planned: 1, completed: 2 } as const
  const t = (c: Campaign) => (Number.isFinite(at(c)) ? at(c) : 0)
  return [...list].sort((a, b) => {
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status]
    if (a.status === 'completed') return t(b) - t(a)
    return Math.abs(t(a) - now.getTime()) - Math.abs(t(b) - now.getTime()) || a.key.localeCompare(b.key)
  })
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
