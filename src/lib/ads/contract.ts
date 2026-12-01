// src/lib/ads/contract.ts
//
// THE lead and event contract for Choose Your Year (free live session on Zoom, Tue Dec 15 2026, 12:00 PM ET).
// Owned by the Hub Ingest session. The Website and University sessions build against it; the plain markdown copy
// for them goes out through the hub-ingest outbox and must say the same thing.
//
// Types and constants only, plus a few pure helpers. No I/O, no imports, no dependency.
//
// RULES (every writer follows these):
//   DEDUPE     A lead is matched to an existing contact on email first, then on phone (last 10 digits), using the
//              same-person rule in src/lib/contacts/same-person.ts (email, any alt_emails address, or the last 10
//              digits of a phone make one person). A lead that matches is a duplicate: it adds the campaign tag (and
//              any hook, warm and qualifier tags) to the existing contact and never creates a second contact.
//   FIRST TOUCH  Attribution is first touch with a 30 day window (ATTRIBUTION). A duplicate never overwrites the
//              contact_attribution row that already exists; the first touch is kept.
//   CONSENT    Consent is never downgraded: a lead without a tick never revokes a consent already given. And it is never
//              overwritten from a no to a yes: a person who opted out (a revoked consent) stays opted out even when a
//              later form arrives ticked. A tick records a grant only where the person has no opt-out on that channel.
//   ATTENDED   A registrant attended when their joins sum to 10 minutes or more (ATTENDED_MIN_MINUTES). Rejoins sum:
//              the participant import has one row per join.
//   STAYED TO END  A participant stayed to the end when any of their joins is present at or after drawing_time
//              (hub_cyy.drawing_time): joined at or before drawing_time and left at or after it (or never left).
//
// PRIVACY: q1, q2, the qualifiers object and the q1:* and q2:* tags NEVER leave the Hub toward Meta. They are not used
// for a custom audience and never sent as a Conversions API parameter. Source, coordinator-inbox 007: "audiences are
// built from registrant lists only, never from health answers (Q1/Q2)."

// ─── Events ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Exactly the values ad_events.event accepts (hub_252 check constraint). */
export const AD_EVENTS = ['lead', 'contacted', 'attended', 'booked', 'held', 'enrolled', 'not_now'] as const
export type AdEvent = (typeof AD_EVENTS)[number]
export const isAdEvent = (v: unknown): v is AdEvent => typeof v === 'string' && (AD_EVENTS as readonly string[]).includes(v)

// ─── UTM ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const
export type UtmKey = (typeof UTM_KEYS)[number]
export type Utm = Partial<Record<UtmKey, string>>

/** The UTM values the Hub puts on a University booking link: ?utm_source=hub&utm_campaign=cyy_dec15&utm_content={step}&cid={contact_id} */
export const BOOKING_LINK_UTM = { utm_source: 'hub', utm_campaign: 'cyy_dec15' } as const
/** The query key that carries the Hub contact id on a booking link. */
export const BOOKING_LINK_CID_KEY = 'cid'

// ─── Attribution (ruling 4, Cameron, Nov 30 2026, NPU Hub chat: "attribution, yes, for number four") ─────────────

export const ATTRIBUTION = { model: 'first_touch', windowDays: 30 } as const

/** contact_attribution.source: where the lead came from. */
export const LEAD_SOURCES = ['meta_lead_form', 'zoom_direct', 'live_page', 'university', 'participant_import'] as const
export type LeadSource = (typeof LEAD_SOURCES)[number]

/** Meta's platform value; contact_attribution.platform is this for a Meta lead and null otherwise. */
export const META_PLATFORMS = ['fb', 'ig'] as const
export type MetaPlatform = (typeof META_PLATFORMS)[number]

// ─── Thresholds ──────────────────────────────────────────────────────────────────────────────────────────────────

export const ATTENDED_MIN_MINUTES = 10

// ─── Settings (org_settings key hub_cyy) ─────────────────────────────────────────────────────────────────────────

export const SETTINGS_KEY = 'hub_cyy'
export interface HubCyySettings {
  /** Zoom meeting id, digits only, as a string. Production: "82760910631". */
  meeting_id: string
  /** ISO 8601 with offset. Production: 2026-12-15T12:00:00-05:00 */
  start_at: string
  /** ISO 8601 with offset. Production: 2026-12-15T12:50:00-05:00 (Cameron, Nov 30 2026, coordinator-inbox 006 item 4) */
  drawing_time: string
  /** Empty until the replay exists. */
  replay_url: string
  giveaway_copy_enabled: boolean
  /** Dry run only: minutes the schedule is compressed into. null on production. */
  time_compression_minutes: number | null
}

// ─── Pipeline ────────────────────────────────────────────────────────────────────────────────────────────────────

export const PIPELINE_NAME = 'Choose Your Year Dec 15'
/** org_settings.crm_pipelines id for the pipeline (pipelines.legacy_key). */
export const PIPELINE_ID = 'pipeline-cyy-dec15'
/** In board order. `id` is the stage's crm_pipelines id (pipeline_stages.legacy_key). */
export const PIPELINE_STAGES = [
  { id: 'stage-cyy-registered', name: 'Registered' },
  { id: 'stage-cyy-contacted', name: 'Contacted' },
  { id: 'stage-cyy-attended', name: 'Attended' },
  { id: 'stage-cyy-stayed-to-end', name: 'Stayed to End' },
  { id: 'stage-cyy-discovery-booked', name: 'Discovery Booked' },
  { id: 'stage-cyy-discovery-held', name: 'Discovery Held' },
  { id: 'stage-cyy-enrolled', name: 'Enrolled' },
  { id: 'stage-cyy-not-now', name: 'Not Now' },
] as const
export type PipelineStageName = (typeof PIPELINE_STAGES)[number]['name']

// ─── Tags (free text on contacts.tags; no registry, nothing has to exist before it is assigned) ──────────────────

export const HOOKS = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'] as const
export type Hook = (typeof HOOKS)[number]
export type HookTag = `hook:${Hook}` | 'hook:organic'

export const TAGS = {
  campaign: 'Choose Your Year Dec 15',
  hookOrganic: 'hook:organic',
  warmW1: 'warm:W1',
  noShow: 'no_show',
  giveawayEligible: 'giveaway_eligible',
  giveawayWinnerPhase1: 'giveaway_winner:phase1',
  giveawayWinner1000Off: 'giveaway_winner:1000off',
  existingClient: 'existing_client',
  doNotCall: 'do_not_call',
} as const
export const HOOK_TAGS: readonly HookTag[] = [...HOOKS.map((h) => `hook:${h}` as HookTag), 'hook:organic']

/** Flags are tags on the contact, never columns. */
export const FLAG_TAGS = [TAGS.noShow, TAGS.giveawayEligible, TAGS.giveawayWinnerPhase1, TAGS.giveawayWinner1000Off,
  TAGS.existingClient, TAGS.doNotCall] as const

const AD_NAME_HOOK = /^NP_Live_H([0-6])(?:_|$)/i

/**
 * Ad names follow NP_Live_H#_<audience>_<format>; the hook is parsed from ad_name (there is no hook field).
 * hook:H0 to hook:H6, or hook:organic when there is no ad or the name does not match.
 */
export function hookFromAdName(adName: string | null | undefined): HookTag {
  const m = AD_NAME_HOOK.exec(String(adName ?? '').trim())
  return m ? (`hook:H${m[1]}` as HookTag) : 'hook:organic'
}

/** True when the ad set is W1: a W1 token in adset_name (split on anything that is not a letter or digit). */
export function isW1AdSet(adsetName: string | null | undefined): boolean {
  return String(adsetName ?? '').split(/[^A-Za-z0-9]+/).some((t) => t.toUpperCase() === 'W1')
}

/** The ad tags for a lead: its hook tag, plus warm:W1 when the ad set is W1. */
export function adTags(lead: { ad_name?: string | null; adset_name?: string | null }): string[] {
  return [hookFromAdName(lead.ad_name), ...(isW1AdSet(lead.adset_name) ? [TAGS.warmW1] : [])]
}

// ─── Qualifiers (q1, q2) ─────────────────────────────────────────────────────────────────────────────────────────
// NEVER sent to Meta (see PRIVACY above). Kept in contact_attribution.q1 / q2, inside contact_attribution.qualifiers,
// and as q1:<slug> / q2:<slug> tags.

export const QUALIFIER_KEYS = ['q1', 'q2'] as const
export type QualifierKey = (typeof QUALIFIER_KEYS)[number]
export type Qualifiers = Partial<Record<QualifierKey, string>>

/**
 * PROVISIONAL. The exact option strings come from the Ads worker when the instant form is final (due Wed Dec 2).
 * Replace this one constant then; nothing else holds the strings.
 */
export const QUALIFIER_OPTIONS_PROVISIONAL: Record<QualifierKey, readonly string[]> = {
  q1: ['Trusting my own decisions'],
  q2: [],
}

/** The Hub's slug rule (slugPart in src/lib/marketing/ui-logic.ts, public.hub_slug in SQL), repeated so this file imports nothing. */
export function slugPart(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
}

/**
 * PROVISIONAL (the ruling on qualifier tags is with Shane and Cameron). The tags for the answers: q1:<slug> and
 * q2:<slug>, in the Hub's prefix:<slug> form (as device:<slug>). A blank answer gives no tag.
 */
export function qualifierTags(q: Qualifiers): string[] {
  return QUALIFIER_KEYS.flatMap((k) => {
    const s = slugPart(String(q[k] ?? ''))
    return s ? [`${k}:${s}`] : []
  })
}

// ─── Consent ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What a payload's consent field means. true: the person ticked it; record a grant unless they have an opt-out on
 * that channel. false or absent: record nothing (never a revoke).
 */
export type ConsentTick = boolean

// ─── Payload 1: Meta lead (instant form "NP Choose Your Year Dec 15 | Registration v1") ────────────────────────────

export interface MetaLead {
  full_name: string
  email: string
  /** As Meta sends it; the Hub normalises. Optional: the form may be submitted without one. */
  phone?: string | null
  q1?: string | null
  q2?: string | null
  email_consent?: ConsentTick
  sms_consent?: ConsentTick
  form_id: string
  /** Meta's lead id (leadgen_id). Unique per lead; the idempotency key (ad_events.external_id for the lead event). */
  lead_id: string
  ad_id?: string | null
  ad_name?: string | null
  adset_id?: string | null
  adset_name?: string | null
  campaign_id?: string | null
  campaign_name?: string | null
  /** ISO 8601. */
  created_time: string
  platform: MetaPlatform
}

// ─── Payload 2: Zoom registrant (API add, and the daily registrant pull) ─────────────────────────────────────────

export interface ZoomRegistrant {
  meeting_id: string
  registrant_id: string
  join_url: string
  email: string
  first_name: string
  last_name?: string | null
  /** ISO 8601. */
  registered_at: string
  /** true: the person signed up on Zoom directly (found by the daily pull, not added by the Hub). source zoom_direct. */
  zoom_direct: boolean
}

// ─── Payload 3: University booking events (discovery call) ───────────────────────────────────────────────────────

export const BOOKING_EVENT_KINDS = ['booked', 'rescheduled', 'held', 'no_show', 'enrolled'] as const
export type BookingEventKind = (typeof BOOKING_EVENT_KINDS)[number]

export interface UniversityBookingEvent {
  kind: BookingEventKind
  /** The Hub contact id from ?cid= on the booking link. Optional: a booking made without the link has none. */
  cid?: string | null
  email: string
  phone?: string | null
  utm_source?: string | null
  utm_medium?: string | null
  utm_campaign?: string | null
  utm_content?: string | null
  utm_term?: string | null
  /** The booking form's questions and answers, as the University holds them. */
  booking_answers?: Record<string, unknown> | null
  /** ISO 8601: when the call is scheduled. Required for booked and rescheduled. */
  scheduled_for?: string | null
  /** The University's booking id (the same id across booked, rescheduled, held and no_show). Idempotency key. */
  external_id: string
  /** Enrolled only: the amount, in dollars. */
  value?: number | null
}

/**
 * How a University kind lands in ad_events (open point 2):
 *   booked       -> booked
 *   rescheduled  -> no new row: metadata.rescheduled_to (and a reschedule count) on the booked row
 *   held         -> held
 *   no_show      -> no held row; the no_show tag on the contact and metadata.no_show on the booked row
 *   enrolled     -> enrolled, with value
 */
export function bookingKindToAdEvent(kind: BookingEventKind): AdEvent | null {
  switch (kind) {
    case 'booked': return 'booked'
    case 'held': return 'held'
    case 'enrolled': return 'enrolled'
    default: return null
  }
}

// ─── Payload 4: Participant import (Zoom participant report, by API or CSV) ──────────────────────────────────────

/** One row per join, so a person who rejoins has several rows and their minutes sum. */
export interface ParticipantRow {
  email: string
  name?: string | null
  /** ISO 8601. */
  join_time: string
  /** ISO 8601. null or absent: still in the meeting when the report was taken. */
  leave_time?: string | null
}

/** Pure: total minutes, attended and stayed_to_end for one person's rows (see ATTENDED and STAYED TO END above). */
export function attendance(rows: ParticipantRow[], drawingTime: string, reportTakenAt: string): {
  minutes: number; attended: boolean; stayed_to_end: boolean
} {
  const draw = Date.parse(drawingTime)
  const end = Date.parse(reportTakenAt)
  let ms = 0
  let stayed = false
  for (const r of rows) {
    const a = Date.parse(r.join_time)
    const b = r.leave_time ? Date.parse(r.leave_time) : end
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) continue
    ms += b - a
    if (a <= draw && b >= draw) stayed = true
  }
  const minutes = ms / 60000
  return { minutes, attended: minutes >= ATTENDED_MIN_MINUTES, stayed_to_end: stayed }
}

// ─── Rows (hub_252) ──────────────────────────────────────────────────────────────────────────────────────────────

/** public.contact_attribution: one row per contact, written once at first touch. */
export interface ContactAttributionRow {
  contact_id: string
  org_id: string
  source: LeadSource
  platform: MetaPlatform | null
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  adset_name: string | null
  ad_id: string | null
  ad_name: string | null
  form_id: string | null
  lead_id: string | null
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  utm_content: string | null
  utm_term: string | null
  q1: string | null
  q2: string | null
  qualifiers: Qualifiers
  booking_answers: Record<string, unknown> | null
  zoom_registrant_id: string | null
  zoom_join_url: string | null
  first_touch_at: string
  landed_via: string | null
}

/** public.ad_events: one row per (contact, event, external_id); a null external_id counts as one value. */
export interface AdEventRow {
  id: string
  org_id: string
  contact_id: string
  event: AdEvent
  at: string
  value: number | null
  source: string
  external_id: string | null
  sent_to_meta_at: string | null
  /** attended: { minutes, stayed_to_end }. booked: { scheduled_for, rescheduled_to?, reschedules?, no_show? }. */
  metadata: Record<string, unknown>
}
