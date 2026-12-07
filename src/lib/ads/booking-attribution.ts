// src/lib/ads/booking-attribution.ts
// Ad attribution from a discovery-call booking (inbox 013 item 1, inbox 014 section 3 items 1 to 4).
//
// ONE DECISION, TWO CALLERS: the booking sync (src/lib/bookings/sync.ts, every 5 minutes, reads nr_bookings.attribution)
// and the University events route (src/lib/ads/booking-events.ts, POST /api/intake/events) both call these pure
// functions, so both store the same thing the same way. No imports (types only), so scripts/ads/ingest-tamper.cjs
// compiles and runs them with no database.
//
// THE RULES
//   first touch   the first-touch columns (utm_*, landing_page, has_click_id, click_ids) are written only when the row is
//                 first written, never after. A contact with no row gets one (source university_booking from the sync)
//                 with the same values in first and latest.
//   latest touch  latest_* are overwritten by each NEWER confirmed discovery booking, compared on the booked time, never by
//                 an older one. The same booking seen again (both paths report it) only fills latest values still empty.
//   discovery     only appointment types that are lead routes in org_settings 'hub_booking_type_routes' (by id, the
//                 table the sync already resolves types from; today discovery-call and wnw-discovery-call). Any other
//                 type writes nothing here.
//   confirmed     only a booking whose status is a confirmed one. A cancelled, released or failed booking writes nothing.
//
// STAFF ONLY: click ids are never logged, never put in a tag, never printed in the UI (only whether one is present:
// has_click_id, latest_has_click_id). Nothing here is ever read by anything the booker sees.
import type { SupabaseClient } from '@supabase/supabase-js'

/** The UTM keys a booking carries, as nr_bookings.attribution and the events route name them. */
export const TOUCH_UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const
/** Click ids, kept only when present. Staff-only data. */
export const CLICK_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid'] as const
export type ClickIdKey = (typeof CLICK_ID_KEYS)[number]
/** nr_bookings.attribution's key for the landing page. */
export const LANDING_PAGE_KEY = 'np_page'
/** contact_attribution.source for a row the booking sync creates. */
export const BOOKING_ATTRIBUTION_SOURCE = 'university_booking'
/** Booking statuses that count as a confirmed booking. */
export const CONFIRMED_BOOKING_STATUSES: readonly string[] = ['confirmed', 'arrived']
/** Longest text kept per value. */
export const TOUCH_TEXT_MAX = 200
export const LANDING_PAGE_MAX = 500

/**
 * The columns this module adds to contact_attribution (migration hub_263). The harness scans every path a non-staff
 * person can reach for these names: none may appear there.
 */
export const BOOKING_ATTRIBUTION_COLUMNS = [
  'landing_page', 'has_click_id', 'click_ids',
  'latest_source', 'latest_medium', 'latest_campaign', 'latest_content', 'latest_term', 'latest_landing_page',
  'latest_click_ids', 'latest_has_click_id', 'latest_booked_at', 'latest_booking_id',
] as const

/** The latest-touch columns as read back (select LATEST_SELECT). */
export const LATEST_SELECT =
  'latest_source, latest_medium, latest_campaign, latest_content, latest_term, latest_landing_page, latest_click_ids, latest_has_click_id, latest_booked_at, latest_booking_id'

export interface BookingTouch {
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  utm_content: string | null
  utm_term: string | null
  landing_page: string | null
  click_ids: Partial<Record<ClickIdKey, string>>
}

export interface LatestTouch {
  latest_source: string | null
  latest_medium: string | null
  latest_campaign: string | null
  latest_content: string | null
  latest_term: string | null
  latest_landing_page: string | null
  latest_click_ids: Partial<Record<ClickIdKey, string>> | null
  latest_has_click_id: boolean
  latest_booked_at: string | null
  latest_booking_id: string | null
}

const text = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t ? t.slice(0, max) : null
}

/** Pure: a booking's touch from nr_bookings.attribution (or an event body). Unknown keys are ignored; cid is not a touch. */
export function readBookingTouch(raw: unknown): BookingTouch {
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const click_ids: Partial<Record<ClickIdKey, string>> = {}
  for (const k of CLICK_ID_KEYS) {
    const v = text(a[k], TOUCH_TEXT_MAX)
    if (v) click_ids[k] = v
  }
  return {
    utm_source: text(a.utm_source, TOUCH_TEXT_MAX), utm_medium: text(a.utm_medium, TOUCH_TEXT_MAX),
    utm_campaign: text(a.utm_campaign, TOUCH_TEXT_MAX), utm_content: text(a.utm_content, TOUCH_TEXT_MAX),
    utm_term: text(a.utm_term, TOUCH_TEXT_MAX), landing_page: text(a[LANDING_PAGE_KEY], LANDING_PAGE_MAX), click_ids,
  }
}

/** Pure: whether a touch carries any click id. */
export const hasClickId = (t: Pick<BookingTouch, 'click_ids'>): boolean => Object.keys(t.click_ids).length > 0

/** Pure: the discovery appointment type ids, from org_settings 'hub_booking_type_routes' (its lead routes). */
export function discoveryTypeIds(raw: unknown): Set<string> {
  const out = new Set<string>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) continue
    if (v && typeof v === 'object' && (v as Record<string, unknown>).kind === 'lead') out.add(id.toLowerCase())
  }
  return out
}

/** Pure: the first-touch columns of a new row. */
export function firstTouchColumns(t: BookingTouch): Record<string, unknown> {
  return {
    utm_source: t.utm_source, utm_medium: t.utm_medium, utm_campaign: t.utm_campaign, utm_content: t.utm_content, utm_term: t.utm_term,
    landing_page: t.landing_page, has_click_id: hasClickId(t), click_ids: hasClickId(t) ? { ...t.click_ids } : null,
  }
}

/** Pure: the latest-touch columns for one booking. */
export function latestTouchColumns(t: BookingTouch, bookedAt: string, bookingId: string): LatestTouch {
  return {
    latest_source: t.utm_source, latest_medium: t.utm_medium, latest_campaign: t.utm_campaign, latest_content: t.utm_content,
    latest_term: t.utm_term, latest_landing_page: t.landing_page, latest_click_ids: hasClickId(t) ? { ...t.click_ids } : null,
    latest_has_click_id: hasClickId(t), latest_booked_at: bookedAt, latest_booking_id: bookingId,
  }
}

export interface TouchInput {
  /** the booking's appointment type id; null when the caller already knows it is a discovery call (the events route) */
  typeId: string | null
  /** discovery type ids (discoveryTypeIds) */
  discoveryTypes: ReadonlySet<string>
  /** the booking's status; null when the caller already knows it is confirmed (the events route's booked kind) */
  status: string | null
  /** the University's booking id, bare (no booking: prefix) */
  bookingId: string
  /** ISO 8601: when the booking was made */
  bookedAt: string
  touch: BookingTouch
  /** the contact's attribution row: null when it has none, else its latest-touch columns */
  existing: Partial<LatestTouch> | null
}

export type TouchPlan =
  | { write: false; reason: 'other_type' | 'not_confirmed' | 'bad_time' | 'older' | 'same_booking_nothing_new' }
  | { write: true; kind: 'insert'; first: Record<string, unknown>; latest: LatestTouch }
  | { write: true; kind: 'latest'; latest: LatestTouch; olderThan: string | null }
  | { write: true; kind: 'fill'; fill: Partial<LatestTouch>; bookingId: string }

const LATEST_TEXT: ReadonlyArray<keyof LatestTouch> = ['latest_source', 'latest_medium', 'latest_campaign', 'latest_content', 'latest_term', 'latest_landing_page']

/** Pure: what one booking writes to the contact's attribution row, given what is there. */
export function planBookingTouch(i: TouchInput): TouchPlan {
  if (i.typeId !== null && !i.discoveryTypes.has(i.typeId.toLowerCase())) return { write: false, reason: 'other_type' }
  if (i.status !== null && !CONFIRMED_BOOKING_STATUSES.includes(i.status.trim().toLowerCase())) return { write: false, reason: 'not_confirmed' }
  const at = Date.parse(i.bookedAt)
  if (!Number.isFinite(at)) return { write: false, reason: 'bad_time' }
  const bookedAt = new Date(at).toISOString()
  const latest = latestTouchColumns(i.touch, bookedAt, i.bookingId)
  if (!i.existing) return { write: true, kind: 'insert', first: firstTouchColumns(i.touch), latest }

  const e = i.existing
  if (e.latest_booking_id && e.latest_booking_id === i.bookingId) {
    // the same booking again (the other path reported it): fill only what is still empty, never overwrite
    const fill: Partial<LatestTouch> = {}
    for (const k of LATEST_TEXT) if (e[k] == null && latest[k] != null) (fill as any)[k] = latest[k]
    if ((e.latest_click_ids == null || !Object.keys(e.latest_click_ids).length) && latest.latest_click_ids) {
      fill.latest_click_ids = latest.latest_click_ids
      fill.latest_has_click_id = true
    }
    return Object.keys(fill).length ? { write: true, kind: 'fill', fill, bookingId: i.bookingId } : { write: false, reason: 'same_booking_nothing_new' }
  }
  const was = e.latest_booked_at ? Date.parse(e.latest_booked_at) : NaN
  if (Number.isFinite(was) && at <= was) return { write: false, reason: 'older' }
  return { write: true, kind: 'latest', latest, olderThan: Number.isFinite(was) ? new Date(was).toISOString() : null }
}

/**
 * Writes one plan. The latest overwrite is guarded in the statement itself (latest_booked_at still null or older), so a
 * newer booking written meanwhile is never overwritten. Returns an error code or null. Logs nothing.
 */
export async function writeBookingTouch(
  db: SupabaseClient, plan: TouchPlan, row: { contact_id: string; org_id: string; source: string; first_touch_at: string },
): Promise<{ wrote: 'insert' | 'latest' | 'fill' | null; code: string | null }> {
  if (!plan.write) return { wrote: null, code: null }
  if (plan.kind === 'insert') {
    const { error } = await db.from('contact_attribution').insert({
      ...row, platform: null, qualifiers: {}, ...plan.first, ...plan.latest,
    })
    if (error && error.code === '23505') return { wrote: null, code: null }
    return error ? { wrote: null, code: error.code ?? 'unknown' } : { wrote: 'insert', code: null }
  }
  if (plan.kind === 'latest') {
    let q = db.from('contact_attribution').update({ ...plan.latest }).eq('contact_id', row.contact_id)
    q = plan.olderThan ? q.lt('latest_booked_at', plan.latest.latest_booked_at!) : q.is('latest_booked_at', null)
    const { data, error } = await q.select('contact_id')
    if (error) return { wrote: null, code: error.code ?? 'unknown' }
    return { wrote: data?.length ? 'latest' : null, code: null }
  }
  const { data, error } = await db.from('contact_attribution').update({ ...plan.fill })
    .eq('contact_id', row.contact_id).eq('latest_booking_id', plan.bookingId).select('contact_id')
  if (error) return { wrote: null, code: error.code ?? 'unknown' }
  return { wrote: data?.length ? 'fill' : null, code: null }
}
