// src/lib/campaigns/setup.ts
// The campaign setup form's rules (hub-analytics inbox 016 item 6). Pure: the route and the harness both call these.
// A new campaign gets its own org_settings key (hub_cmp_<key>), copied from the default campaign's settings minus
// everything that belongs to one event, so Dec 29 never edits hub_cyy and Dec 15's numbers cannot move.
import { CAMPAIGN_KEY, RESERVED_KEYS, workshopDateOf, type Campaign } from '@/lib/campaigns/campaigns'

export interface SetupInput {
  label?: unknown; key?: unknown; event_date?: unknown; event_time?: unknown; ad_start?: unknown; ad_end?: unknown
  pipeline_key?: unknown; meeting_id?: unknown; show_rate_pct?: unknown; meta_form_ids?: unknown; klaviyo_list_ids?: unknown
  workshop_date?: unknown; meta_campaign_match?: unknown; drawing_time?: unknown; auto_pull?: unknown
}
export interface SetupOk {
  ok: true
  row: { key: string; label: string; pipeline_key: string; settings_key: string; ad_start: string; ad_end: string | null; event_at: string; status: 'planned'; show_rate_target: number }
  routing: { meeting_id: string; meta_form_ids: string[]; klaviyo_list_ids: string[]; workshop_date: string; meta_campaign_match: string; drawing_time: string; auto_pull: boolean }
}
export type SetupResult = SetupOk | { ok: false; error: string }

const DATE = /^\d{4}-\d{2}-\d{2}$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const asList = (v: unknown): string[] => (Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean)

/** The ISO time (with its New York offset) of a New York date and time, DST included. null for an impossible date. */
export function nyIso(date: string, time: string): string | null {
  if (!DATE.test(date) || !TIME.test(time)) return null
  const [y, m, d] = date.split('-').map(Number), [hh, mm] = time.split(':').map(Number)
  const want = Date.UTC(y, m - 1, d, hh, mm)
  const offsetAt = (utc: number) => {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const p = Object.fromEntries(f.formatToParts(new Date(utc)).map((x) => [x.type, x.value]))
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - utc
  }
  let utc = want - offsetAt(want)
  utc = want - offsetAt(utc)
  const off = offsetAt(utc) / 60000
  const back = new Date(utc + off * 60000)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null
  const sign = off < 0 ? '-' : '+', a = Math.abs(off)
  return `${date}T${time}:00${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`
}

/** A key from a name: "Choose Your Year Dec 29" is choose_your_year_dec_29. */
export const keyFromLabel = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)

/**
 * Pure: the form's input as a row to insert, or the first thing wrong, in words. `others` are the campaigns that exist
 * and their settings (for the collision checks: a key, a Zoom meeting, a form or a list may belong to one campaign).
 */
export function validateSetup(input: SetupInput, others: readonly { campaign: Campaign; settings: unknown }[], pipelineKeys: readonly string[]): SetupResult {
  const bad = (error: string): SetupResult => ({ ok: false, error })
  const label = typeof input.label === 'string' ? input.label.trim() : ''
  if (!label) return bad('Give the campaign a name.')
  const key = typeof input.key === 'string' && input.key.trim() ? input.key.trim().toLowerCase() : keyFromLabel(label)
  if (!CAMPAIGN_KEY.test(key) || key.length > 40) return bad('The key must be 2 to 40 characters: lowercase letters, digits and underscores, starting with a letter or digit.')
  if (RESERVED_KEYS.includes(key)) return bad(`The key ${key} is reserved. Pick another.`)
  if (others.some((o) => o.campaign.key === key)) return bad(`A campaign with the key ${key} already exists.`)
  const eventDate = String(input.event_date ?? ''), eventTime = String(input.event_time ?? '')
  const eventAt = nyIso(eventDate, eventTime)
  if (!eventAt) return bad('Give the event date (YYYY-MM-DD) and start time (HH:MM, New York time).')
  const adStart = String(input.ad_start ?? '')
  if (!DATE.test(adStart)) return bad('The ads start date is required (YYYY-MM-DD), so this campaign does not count an earlier campaign\'s spend.')
  const adEnd = input.ad_end ? String(input.ad_end) : null
  if (adEnd && !DATE.test(adEnd)) return bad('The ads end date must be YYYY-MM-DD, or empty for the event date.')
  if (adStart > eventDate) return bad('The ads start date must be on or before the event date.')
  if (adEnd && adEnd < adStart) return bad('The ads end date must be on or after the ads start date.')
  const pipeline = typeof input.pipeline_key === 'string' ? input.pipeline_key.trim() : ''
  if (!pipeline || !pipelineKeys.includes(pipeline)) return bad('Pick one of the existing pipelines. Create the pipeline first (its eight stages by name).')
  if (others.some((o) => o.campaign.pipelineKey === pipeline)) return bad('That pipeline already belongs to another campaign. A campaign needs its own, or its cards would be counted in both.')
  const meeting = String(input.meeting_id ?? '').replace(/\D/g, '')
  if (meeting && !/^\d{9,12}$/.test(meeting)) return bad('A Zoom meeting id is 9 to 12 digits.')
  const forms = asList(input.meta_form_ids), lists = asList(input.klaviyo_list_ids)
  const pct = Number(input.show_rate_pct ?? 40)
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return bad('The show-rate target is a percentage from 0 to 100.')
  const workshop = String(input.workshop_date ?? '').trim() || eventDate
  if (!DATE.test(workshop)) return bad('The workshop date must be YYYY-MM-DD, or empty for the event date.')
  const match = String(input.meta_campaign_match ?? '').trim()
  const draw = String(input.drawing_time ?? '').trim()
  const drawAt = draw ? nyIso(eventDate, draw) : ''
  if (drawAt === null) return bad('The drawing time must be HH:MM, New York time, or empty.')
  for (const o of others) {
    if (workshopDateOf(o.campaign, o.settings) === workshop) return bad(`The workshop date ${workshop} already belongs to ${o.campaign.label}.`)
    const s = (o.settings && typeof o.settings === 'object' ? o.settings : {}) as Record<string, unknown>
    if (meeting && String(s.meeting_id ?? '') === meeting) return bad(`That Zoom meeting already belongs to ${o.campaign.label}.`)
    const of = asList(s.meta_form_ids).find((f) => forms.includes(f)); if (of) return bad(`Meta form ${of} already belongs to ${o.campaign.label}.`)
    const ol = asList(s.klaviyo_list_ids).find((f) => lists.includes(f)); if (ol) return bad(`Klaviyo list ${ol} already belongs to ${o.campaign.label}.`)
  }
  return {
    ok: true,
    row: { key, label, pipeline_key: pipeline, settings_key: `hub_cmp_${key}`, ad_start: adStart, ad_end: adEnd, event_at: eventAt, status: 'planned', show_rate_target: Math.round(pct * 10) / 1000 },
    routing: { meeting_id: meeting, meta_form_ids: forms, klaviyo_list_ids: lists, workshop_date: workshop, meta_campaign_match: match, drawing_time: drawAt, auto_pull: input.auto_pull === true },
  }
}

/** Fields of the default campaign's settings that belong to one event, never copied to a new campaign. */
export const EVENT_FIELDS = ['meeting_id', 'start_at', 'drawing_time', 'replay_url', 'meta_form_ids', 'meta_form_sms_kinds', 'klaviyo_list_ids',
  'sms_campaign_id', 'auto_pull', 'time_compression_minutes', 'giveaway_copy_enabled', 'workshop_date', 'meta_campaign_match'] as const

/**
 * Pure: the new campaign's settings value: the default campaign's shared settings (call assignee, page versions, test
 * emails, workbook text, ...) without the per-event fields, then this event's own. Automatic pulls are as the form says; the text
 * campaign (sms_campaign_id) is set by a person for this event.
 */
export function newCampaignSettings(base: unknown, ok: SetupOk): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (base && typeof base === 'object' && !Array.isArray(base)) for (const [k, v] of Object.entries(base)) if (!(EVENT_FIELDS as readonly string[]).includes(k)) out[k] = v
  out.start_at = ok.row.event_at
  if (ok.routing.meeting_id) out.meeting_id = ok.routing.meeting_id
  out.meta_form_ids = ok.routing.meta_form_ids
  out.klaviyo_list_ids = ok.routing.klaviyo_list_ids
  out.auto_pull = ok.routing.auto_pull
  out.workshop_date = ok.routing.workshop_date
  if (ok.routing.meta_campaign_match) out.meta_campaign_match = ok.routing.meta_campaign_match
  if (ok.routing.drawing_time) out.drawing_time = ok.routing.drawing_time
  return out
}
