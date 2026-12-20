// src/lib/ads/booking-events.ts
// University booking events for Choose Your Year Dec 15 (inbox 006 section 3): booked, rescheduled, held, no_show and
// enrolled, posted by the University to POST /api/intake/events (UniversityBookingEvent in contract.ts).
//
// EVERY DECISION IS A PURE FUNCTION (intakeAuthorized, validateBookingEvent, resolveBookingContact, planBookingEvent)
// so scripts/ads/ingest-tamper.cjs tests them with no database. handleBookingEvent only reads, then writes what the
// plan says.
//
// WHAT IT WRITES, AND NOTHING ELSE: contacts (a booker the Hub did not know; a missing tag), contact_attribution (a
// first-touch row only when the contact has none; booking_answers only where still null; the latest touch from a booked
// event through src/lib/ads/booking-attribution.ts), ad_events, and the card
// through hub_pipeline_place. Never consent (a booking carries none), never a send, never an enrollment. First touch is
// never changed.
//
// NO ENROLLMENT THROUGH THE CARD: a new position raises a 'stage:<id>' entry event. When an active campaign route
// listens on the target stage the card is left where it is and the event row says so (metadata.stage_move_skipped =
// the route key); /ads/calls lists those. The ad_events row and the tag are always written.
//
// Logs carry the kind, the external_id and the outcome: never the body, an email or a phone.
import { activeSettingsKey, activeCampaignKey, activeCampaignTag, FIRST_CAMPAIGN_KEY, UNASSIGNED_KEY } from '@/lib/campaigns/active'
import { campaignOfRecord, registrationsByContact, ownerAt } from '@/lib/campaigns/attribute'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isUsableEmail } from '@/lib/contacts/match'
import { toE164 } from '@/lib/phone'
import {
  BOOKING_EVENT_KINDS, BOOKING_EVENT_SOURCE, BOOKING_KIND_STAGE, UNIVERSITY_CONTACT_SOURCE, SETTINGS_KEY, TAGS, UTM_KEYS,
  BOOKING_ID_PREFIX, BOOKING_SYNC_SOURCE, PLATFORM_SYNC_SOURCE, DISCOVERY_APPOINTMENT_TYPES, HELD_STATUSES, CONFIRMED_STATUSES,
  CANCELLED_STATUSES, NO_SHOW_STATUSES, NOT_A_BOOKING_STATUSES, DEFAULT_CALL_MINUTES, ATTRIBUTION,
  hookFromUtm, hookTags, hookCodes, storedExternalId, bookingExternalId, paymentExternalId, isPhase1Product, paidNetCents,
  type UniversityBookingEvent, type PipelineStageName, type HubCyySettings,
} from '@/lib/ads/contract'
import { personKeys } from '@/lib/contacts/same-person'
import { cyyPipeline, forwardMove, moveForward } from '@/lib/pipelines/live-show'
import { loadPipelines } from '@/lib/pipelines/positions'
import { buildIndex, matchRow, liveContacts, createContact, addMissingTags, listeningRoutes, type ContactSnap } from '@/lib/ads/klaviyo-import'
import {
  BOOKING_ATTRIBUTION_SOURCE, CLICK_ID_KEYS, LANDING_PAGE_KEY, LATEST_SELECT, firstTouchColumns, latestTouchColumns, planBookingTouch,
  readBookingTouch, writeBookingTouch, type LatestTouch, type TouchPlan,
} from '@/lib/ads/booking-attribution'
import { REGISTRATION_EVENT, REGISTRATION_SOURCES } from '@/lib/ads/registrations'
import { attendanceGate, loadAttendanceFacts, type AttendanceGate } from '@/lib/bookings/attendance'

/** Tables this module writes, and RPCs it calls. Nothing else. */
export const BOOKING_WRITE_TABLES = ['contacts', 'contact_attribution', 'ad_events'] as const
export const BOOKING_WRITE_RPCS = ['hub_pipeline_place'] as const

const fail = (what: string, e: { code?: string } | null) => new Error(`${what} read: ${e?.code ?? 'unknown'}`)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EXTERNAL_ID = /^[A-Za-z0-9:_.\-]{1,200}$/

// ─── Auth ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Pure: the Authorization header against `Bearer <secret>`, compared in constant time (both sides hashed, so the lengths
 * match). A missing header, a wrong one, or an unset or short secret is refused: it never fails open.
 */
export function intakeAuthorized(auth: string | null | undefined, secret: string | null | undefined): boolean {
  if (!secret || secret.trim().length < 32) return false
  if (!auth) return false
  const got = createHash('sha256').update(auth).digest()
  const want = createHash('sha256').update(`Bearer ${secret}`).digest()
  return timingSafeEqual(got, want)
}

// ─── Validation ──────────────────────────────────────────────────────────────────────────────────────────────────

const optStr = (v: unknown) => v === undefined || v === null || typeof v === 'string'
const isIso = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v))

/** Pure: the body against UniversityBookingEvent. A bad body names the fields only, never their values. */
export function validateBookingEvent(body: unknown): { ok: true; event: UniversityBookingEvent } | { ok: false; fields: string[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, fields: ['body'] }
  const b = body as Record<string, unknown>
  const bad: string[] = []
  if (!(BOOKING_EVENT_KINDS as readonly unknown[]).includes(b.kind)) bad.push('kind')
  if (typeof b.email !== 'string' || !isUsableEmail(b.email.trim())) bad.push('email')
  if (typeof b.external_id !== 'string' || !EXTERNAL_ID.test(b.external_id)) bad.push('external_id')
  if (!(b.cid === undefined || b.cid === null || (typeof b.cid === 'string' && UUID.test(b.cid)))) bad.push('cid')
  if (!optStr(b.phone)) bad.push('phone')
  for (const k of UTM_KEYS) if (!optStr(b[k])) bad.push(k)
  for (const k of [...CLICK_ID_KEYS, LANDING_PAGE_KEY]) if (!optStr(b[k])) bad.push(k)
  if (!(b.booking_answers === undefined || b.booking_answers === null || (typeof b.booking_answers === 'object' && !Array.isArray(b.booking_answers)))) bad.push('booking_answers')
  const needsTime = b.kind === 'booked' || b.kind === 'rescheduled'
  if (needsTime ? !isIso(b.scheduled_for) : !(b.scheduled_for === undefined || b.scheduled_for === null || isIso(b.scheduled_for))) bad.push('scheduled_for')
  if (!(b.value === undefined || b.value === null || (typeof b.value === 'number' && Number.isFinite(b.value) && b.value >= 0))) bad.push('value')
  if (bad.length) return { ok: false, fields: bad }
  const s = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
  return {
    ok: true,
    event: {
      kind: b.kind as UniversityBookingEvent['kind'], cid: s(b.cid), email: String(b.email).trim(), phone: s(b.phone),
      utm_source: s(b.utm_source), utm_medium: s(b.utm_medium), utm_campaign: s(b.utm_campaign), utm_content: s(b.utm_content), utm_term: s(b.utm_term),
      gclid: s(b.gclid), gbraid: s(b.gbraid), wbraid: s(b.wbraid), fbclid: s(b.fbclid), np_page: s(b.np_page),
      booking_answers: (b.booking_answers as Record<string, unknown> | null | undefined) ?? null,
      // stored in the one id scheme: booking:<id> for a booking kind, payment:<id> for enrolled
      scheduled_for: s(b.scheduled_for), external_id: storedExternalId(b.kind as UniversityBookingEvent['kind'], String(b.external_id)),
      value: typeof b.value === 'number' ? b.value : null,
    },
  }
}

// ─── The contact ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface ResolveFacts {
  /** the contact an earlier event for this external_id was written to (merges followed), or null */
  prior: string | null
  /** ?cid= when it is a live contact of this org (merges followed), else null */
  cid: string | null
  /** email first, then phone by last 10 digits (matchRow), or null */
  matched: string | null
  /** hub_booking_syncs.contact_id for this booking id (the booking sync already linked one), or null */
  bookingSync: string | null
}
export type ResolvedBy = 'prior_event' | 'cid' | 'email_or_phone' | 'booking_sync' | 'new' | 'derived'

/**
 * Pure: the earlier event's contact (so one booking never lands on two people), else cid, else email then phone, else
 * the contact the booking sync already linked; only when none of them gives one is a contact created.
 */
export function resolveBookingContact(f: ResolveFacts): { contactId: string | null; by: ResolvedBy } {
  if (f.prior) return { contactId: f.prior, by: 'prior_event' }
  if (f.cid) return { contactId: f.cid, by: 'cid' }
  if (f.matched) return { contactId: f.matched, by: 'email_or_phone' }
  if (f.bookingSync) return { contactId: f.bookingSync, by: 'booking_sync' }
  return { contactId: null, by: 'new' }
}

// ─── The plan ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface BookingFacts {
  /** the resolved contact, or null: a new one is created */
  contact: Pick<ContactSnap, 'id' | 'tags'> | null
  /** the contact's attribution row (booking_answers and its latest-touch columns), or null when it has none */
  attribution: ({ booking_answers: unknown } & Partial<LatestTouch>) | null
  /** stage name of the contact's card in Choose Your Year Dec 15, or null */
  card: string | null
  /** this booking's booked row on this contact, or null */
  booked: { id: string; metadata: Record<string, unknown> } | null
  /** whether this booking's held and enrolled rows exist on this contact */
  has: { held: boolean; enrolled: boolean }
  /** this booking's held row, when it exists (to clear or remove an inferred one) */
  heldRow?: { id: string; metadata: Record<string, unknown> } | null
  /** active campaign route keys of the org */
  routeKeys: string[]
  /** stage id by name */
  stageIds: Partial<Record<PipelineStageName, string>>
  /** hub_cyy.extra_hook_codes (hookFromUtm reads them with HOOK_CODES); absent is none */
  extraHookCodes?: readonly string[]
}

export interface BookingPlan {
  create: Record<string, unknown> | null
  attribution: Record<string, unknown> | null
  /** booking_answers to write where the stored value is still null */
  fillAnswers: Record<string, unknown> | null
  tagsToAdd: string[]
  /** ad_events rows to insert (contact_id added at write time) */
  inserts: Array<Record<string, unknown>>
  /** the booked row's whole new metadata, or null */
  bookedPatch: { id: string; metadata: Record<string, unknown> } | null
  /** the stage to move the card to, or null */
  move: PipelineStageName | null
  /** the route key that kept the card where it is, or null */
  moveSkipped: string | null
  /** other existing rows' whole new metadata (a held row losing its inferred mark) */
  rowPatches?: Array<{ id: string; metadata: Record<string, unknown> }>
  /** inferred held rows to delete (a no-show mark arrived); a held row that is not inferred is never listed */
  deleteInferredHeld?: string[]
  /** the latest touch on an existing attribution row (a booked event only; src/lib/ads/booking-attribution.ts), or null */
  touch?: TouchPlan | null
  /** nothing to write: a repeat */
  duplicate: boolean
}

/** Pure: everything one University event writes, given what is already there. `nowIso` is the time the Hub received it. */
export function planBookingEvent(ev: UniversityBookingEvent, orgId: string, f: BookingFacts, nowIso: string): BookingPlan {
  const hook = hookFromUtm(ev.utm_content, f.extraHookCodes ?? [])
  const tag = activeCampaignTag()
  const want = Array.from(new Set([...(tag ? [tag] : []), ...(f.attribution ? [] : hookTags(hook)), ...(ev.kind === 'no_show' ? [TAGS.noShow] : [])]))
  const have = f.contact?.tags ?? []
  const tagsToAdd = f.contact ? want.filter((t) => !have.includes(t)) : []
  const utm = Object.fromEntries(UTM_KEYS.map((k) => [k, ev[k] ?? null]))
  const answers = ev.booking_answers && Object.keys(ev.booking_answers).length ? ev.booking_answers : null

  const create = f.contact ? null : {
    org_id: orgId, first_name: 'Unknown', last_name: '', email: ev.email, phone: ev.phone ? toE164(ev.phone) ?? ev.phone : null,
    source: UNIVERSITY_CONTACT_SOURCE, acquisition_source: BOOKING_EVENT_SOURCE, tags: want,
  }
  // the ad source (inbox 013, 014): the same pure rules as the booking sync. First touch only on a new row; the latest
  // touch from a booked event only, booked time = the time the Hub received it, booking id without its prefix
  const touch = readBookingTouch(ev)
  const bareBooking = ev.external_id.startsWith(BOOKING_ID_PREFIX) ? ev.external_id.slice(BOOKING_ID_PREFIX.length) : ev.external_id
  const attribution = f.attribution ? null : {
    org_id: orgId, source: BOOKING_EVENT_SOURCE, platform: null, ...utm, q1: null, q2: null, qualifiers: {},
    booking_answers: answers, first_touch_at: nowIso, landed_via: null,
    ...firstTouchColumns(touch), ...(ev.kind === 'booked' ? latestTouchColumns(touch, nowIso, bareBooking) : {}),
  }
  const touchPlan = f.attribution && ev.kind === 'booked'
    ? planBookingTouch({ typeId: null, discoveryTypes: new Set(), status: null, bookingId: bareBooking, bookedAt: nowIso, touch, existing: f.attribution })
    : null
  const touchWrite = touchPlan && touchPlan.write ? touchPlan : null
  const fillAnswers = f.attribution && f.attribution.booking_answers == null && answers ? answers : null

  const row = (event: 'booked' | 'held' | 'enrolled', metadata: Record<string, unknown>, value: number | null = null) =>
    ({ org_id: orgId, event, at: nowIso, value, source: BOOKING_EVENT_SOURCE, external_id: ev.external_id, metadata })
  const inserts: Array<Record<string, unknown>> = []
  let bookedPatch: BookingPlan['bookedPatch'] = null

  if (!f.booked && ev.kind !== 'enrolled') {
    // the booked row: the real one, or (held, no_show or rescheduled arriving first) one inferred from what is known.
    // enrolled carries a payment id, not a booking id, so it never infers a booked row.
    const meta: Record<string, unknown> = { scheduled_for: ev.scheduled_for ?? null }
    if (ev.kind !== 'booked') { meta.inferred = true; meta.inferred_from = ev.kind }
    if (ev.kind === 'no_show') meta.no_show = true
    inserts.push(row('booked', meta))
  } else if (f.booked) {
    const m = { ...f.booked.metadata }
    let changed = false
    if (ev.kind === 'rescheduled') {
      const current = (m.rescheduled_to ?? m.scheduled_for ?? null) as string | null
      if (ev.scheduled_for && current !== ev.scheduled_for) {
        m.rescheduled_to = ev.scheduled_for
        m.reschedules = (Number(m.reschedules) || 0) + 1
        changed = true
      }
    }
    if (ev.kind === 'no_show' && m.no_show !== true) { m.no_show = true; changed = true }
    if (changed) bookedPatch = { id: f.booked.id, metadata: m }
  }
  if (ev.kind === 'held' && !f.has.held) inserts.push(row('held', {}))
  // a real held for an inferred held row clears the mark; a no-show for one removes it (inbox 008 section 4)
  const rowPatches: Array<{ id: string; metadata: Record<string, unknown> }> = []
  const deleteInferredHeld: string[] = []
  if (f.heldRow && f.heldRow.metadata.inferred === true) {
    if (ev.kind === 'held') rowPatches.push({ id: f.heldRow.id, metadata: clearInferred(f.heldRow.metadata) })
    if (ev.kind === 'no_show') deleteInferredHeld.push(f.heldRow.id)
  }
  if (ev.kind === 'enrolled' && !f.has.enrolled) inserts.push(row('enrolled', {}, ev.value ?? null))

  // the card: forward only (a Not Now card reopens for these three), and never while a route listens on the target
  const target = BOOKING_KIND_STAGE[ev.kind]
  // an unplaced booking moves no campaign's card
  const { move, moveSkipped } = target && activeCampaignKey() !== UNASSIGNED_KEY ? cardMove(f.card, target, f.routeKeys, f.stageIds) : { move: null, moveSkipped: null }
  if (moveSkipped) {
    const own = inserts.find((r) => r.event === BOOKING_KIND_STAGE_EVENT[ev.kind])
    if (own) own.metadata = { ...(own.metadata as Record<string, unknown>), stage_move_skipped: moveSkipped }
  }

  const duplicate = !create && !attribution && !fillAnswers && !tagsToAdd.length && !inserts.length && !bookedPatch && !move
    && !rowPatches.length && !deleteInferredHeld.length && !touchWrite
  return { create, attribution, fillAnswers, tagsToAdd, inserts, bookedPatch, move, moveSkipped, duplicate, rowPatches, deleteInferredHeld, touch: touchWrite }
}

/** A held row's metadata without the inferred mark. */
export function clearInferred(m: Record<string, unknown>): Record<string, unknown> {
  const { inferred: _i, basis: _b, ...rest } = m
  return { ...rest, confirmed_by: 'status' }
}

/**
 * Pure, THE card rule for every University and derived event: forward only (forwardMove; a Not Now card reopens for
 * Discovery Booked, Discovery Held and Enrolled), and held back while an active route listens on the target stage.
 */
export function cardMove(card: string | null, target: PipelineStageName, routeKeys: string[], stageIds: Partial<Record<PipelineStageName, string>>):
  { move: PipelineStageName | null; moveSkipped: string | null } {
  if (!forwardMove(card, target)) return { move: null, moveSkipped: null }
  const stageId = stageIds[target]
  const hit = stageId ? listeningRoutes(routeKeys, [], [stageId])[0] ?? null : null
  return hit ? { move: null, moveSkipped: hit } : { move: target, moveSkipped: null }
}

/** The event row that carries stage_move_skipped for each kind that moves the card. */
const BOOKING_KIND_STAGE_EVENT: Readonly<Record<UniversityBookingEvent['kind'], string | null>> = {
  booked: 'booked', rescheduled: null, held: 'held', no_show: null, enrolled: 'enrolled',
}

// ─── Database ────────────────────────────────────────────────────────────────────────────────────────────────────

export type BookingProblem = 'settings_missing' | 'settings_ambiguous' | 'pipeline_missing'

export interface BookingResult {
  outcome: 'written' | 'duplicate'
  contact: ResolvedBy
  wrote: { contact: number; attribution: number; answers: number; tags: number; events: number; patched: number; deleted: number; card: number; touch?: number }
  stage_move_skipped: string | null
  errors: Array<{ step: string; code: string }>
}

/** Follows merged_into_id to the live contact of this org (at most 5 hops), or null. */
async function liveContactId(db: SupabaseClient, orgId: string, id: string | null): Promise<string | null> {
  let cur = id
  for (let i = 0; cur && i < 5; i++) {
    const { data, error } = await db.from('contacts').select('id, org_id, merged_into_id').eq('id', cur).maybeSingle()
    if (error) throw fail('contacts', error)
    const c = data as { id: string; org_id: string; merged_into_id: string | null } | null
    if (!c || c.org_id !== orgId) return null
    if (!c.merged_into_id) return c.id
    cur = c.merged_into_id
  }
  return null
}

/** The one org that has hub_cyy (the event carries no org). */
export async function bookingOrg(db: SupabaseClient): Promise<{ orgId: string | null; problem: BookingProblem | null }> {
  const { data, error } = await db.from('org_settings').select('org_id').eq('setting_key', SETTINGS_KEY)
  if (error) throw fail('org_settings', error)
  const orgs = Array.from(new Set(((data ?? []) as any[]).map((r) => String(r.org_id))))
  if (!orgs.length) return { orgId: null, problem: 'settings_missing' }
  if (orgs.length > 1) return { orgId: null, problem: 'settings_ambiguous' }
  return { orgId: orgs[0], problem: null }
}

/** Reads, plans and writes one event. A repeat writes nothing. */
export async function handleBookingEvent(db: SupabaseClient, ev: UniversityBookingEvent, now = new Date()): Promise<{ problem: BookingProblem } | BookingResult> {
  const org = await bookingOrg(db)
  if (!org.orgId) return { problem: org.problem! }
  const orgId = org.orgId
  const pipelines = await loadPipelines(db, orgId)
  const cyy = cyyPipeline(pipelines)
  if (!cyy) return { problem: 'pipeline_missing' }

  // every earlier row of this booking (any contact): the contact it went to, and which rows exist
  const { data: prior, error: pErr } = await db.from('ad_events').select('id, contact_id, event, metadata')
    .eq('org_id', orgId).eq('external_id', ev.external_id).in('event', ['booked', 'held', 'enrolled'])
  if (pErr) throw fail('ad_events', pErr)
  const priorRows = (prior ?? []) as Array<{ id: string; contact_id: string; event: string; metadata: Record<string, unknown> }>

  const contacts = await liveContacts(db, orgId)
  const m = matchRow(buildIndex(contacts), ev.email, ev.phone ?? null)
  let bookingSync: string | null = null
  const bare = ev.external_id.startsWith(BOOKING_ID_PREFIX) ? ev.external_id.slice(BOOKING_ID_PREFIX.length) : ''
  if (UUID.test(bare)) {
    const { data, error } = await db.from('hub_booking_syncs').select('contact_id').eq('booking_id', bare).maybeSingle()
    if (error) throw fail('hub_booking_syncs', error)
    bookingSync = await liveContactId(db, orgId, ((data as any)?.contact_id as string | undefined) ?? null)
  }
  const resolved = resolveBookingContact({
    prior: await liveContactId(db, orgId, priorRows[0]?.contact_id ?? null),
    cid: await liveContactId(db, orgId, ev.cid ?? null),
    matched: m?.id ?? null,
    bookingSync,
  })
  const byId = new Map(contacts.map((c) => [c.id, c]))
  let contact: Pick<ContactSnap, 'id' | 'tags'> | null = null
  if (resolved.contactId) {
    contact = byId.get(resolved.contactId) ?? null
    if (!contact) {
      const { data, error } = await db.from('contacts').select('id, tags').eq('id', resolved.contactId).maybeSingle()
      if (error) throw fail('contacts', error)
      contact = (data as any) ?? { id: resolved.contactId, tags: [] }
    }
  }

  let attribution: BookingFacts['attribution'] = null, card: string | null = null
  if (contact) {
    const [a, pos] = await Promise.all([
      db.from('contact_attribution').select(`booking_answers, ${LATEST_SELECT}`).eq('contact_id', contact.id).maybeSingle(),
      db.from('contact_pipeline_positions').select('stage_id').eq('contact_id', contact.id).eq('pipeline_id', cyy.pipeline.id).maybeSingle(),
    ])
    if (a.error) throw fail('contact_attribution', a.error)
    if (pos.error) throw fail('positions', pos.error)
    attribution = (a.data as any) ?? null
    const sid = (pos.data as any)?.stage_id as string | undefined
    card = sid ? cyy.pipeline.stages.find((s) => s.id === sid)?.name ?? '?' : null
  }
  const mine = priorRows.filter((r) => contact && r.contact_id === contact.id)
  const bookedRow = mine.find((r) => r.event === 'booked')
  const { data: routes, error: rErr } = await db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true)
  if (rErr) throw fail('campaign_routes', rErr)
  // the same hook codes as the Klaviyo import (one function, hookFromUtm); an invalid extra code is left out here, so an
  // event is never refused for it
  const { data: setRow, error: sErr } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', activeSettingsKey()).maybeSingle()
  if (sErr) throw fail('org_settings', sErr)
  const extraHookCodes = hookCodes((setRow as any)?.setting_value?.extra_hook_codes)

  const plan = planBookingEvent(ev, orgId, {
    extraHookCodes,
    contact, attribution, card,
    booked: bookedRow ? { id: bookedRow.id, metadata: bookedRow.metadata ?? {} } : null,
    has: { held: mine.some((r) => r.event === 'held'), enrolled: mine.some((r) => r.event === 'enrolled') },
    heldRow: (() => { const h = mine.find((r) => r.event === 'held'); return h ? { id: h.id, metadata: h.metadata ?? {} } : null })(),
    routeKeys: ((routes ?? []) as any[]).map((r) => String(r.source_key)),
    stageIds: Object.fromEntries(Array.from(cyy.stages.entries()).map(([n, s]) => [n, s.id])),
  }, now.toISOString())

  return writeBookingPlan(db, orgId, plan, contact?.id ?? null, resolved.by, pipelines)
}

/** Writes one plan. A step that fails records its code; the rest still runs. */
export async function writeBookingPlan(db: SupabaseClient, orgId: string, plan: BookingPlan, contactId: string | null, by: ResolvedBy,
  pipelines?: Parameters<typeof cyyPipeline>[0], moveSource = 'university_event'): Promise<BookingResult> {
  const res: BookingResult = { outcome: plan.duplicate ? 'duplicate' : 'written', contact: by,
    wrote: { contact: 0, attribution: 0, answers: 0, tags: 0, events: 0, patched: 0, deleted: 0, card: 0 }, stage_move_skipped: plan.moveSkipped, errors: [] }
  if (plan.duplicate) return res
  const err = (step: string, e: { code?: string } | null) => res.errors.push({ step, code: e?.code ?? 'unknown' })
  let id = contactId
  if (plan.create) {
    const made = await createContact(db, plan.create)
    if (!made.id) { err('contact', { code: made.code ?? undefined }); return res }
    id = made.id; res.wrote.contact++
  }
  if (!id) { err('contact', { code: 'none' }); return res }
  if (plan.attribution) {
    const { error } = await db.from('contact_attribution').insert({ ...plan.attribution, contact_id: id })
    if (error && error.code !== '23505') err('attribution', error); else if (!error) res.wrote.attribution++
  }
  if (plan.touch) {
    const t = await writeBookingTouch(db, plan.touch, { contact_id: id, org_id: orgId, source: BOOKING_EVENT_SOURCE, first_touch_at: new Date().toISOString() })
    if (t.code) err('touch', { code: t.code }); else if (t.wrote) res.wrote.touch = (res.wrote.touch ?? 0) + 1
  }
  if (plan.fillAnswers) {
    const { error } = await db.from('contact_attribution').update({ booking_answers: plan.fillAnswers }).eq('contact_id', id).is('booking_answers', null)
    if (error) err('booking_answers', error); else res.wrote.answers++
  }
  if (plan.tagsToAdd.length) {
    const t = await addMissingTags(db, id, plan.tagsToAdd)
    if (t.code) err('tags', { code: t.code }); else res.wrote.tags += t.added
  }
  for (const r of plan.inserts) {
    const { error } = await db.from('ad_events').insert({ ...r, contact_id: id })
    if (error && error.code !== '23505') err(`event_${r.event}`, error); else if (!error) res.wrote.events++
  }
  if (plan.bookedPatch) {
    const { error } = await db.from('ad_events').update({ metadata: plan.bookedPatch.metadata }).eq('id', plan.bookedPatch.id)
    if (error) err('booked_metadata', error); else res.wrote.patched++
  }
  for (const p of plan.rowPatches ?? []) {
    const { error } = await db.from('ad_events').update({ metadata: p.metadata }).eq('id', p.id)
    if (error) err('row_metadata', error); else res.wrote.patched++
  }
  for (const rowId of plan.deleteInferredHeld ?? []) {
    // the one delete: an inferred held row, re-checked in the statement itself
    const { error } = await db.from('ad_events').delete().eq('id', rowId).eq('event', 'held').eq('metadata->>inferred', 'true')
    if (error) err('held_delete', error); else res.wrote.deleted++
  }
  if (plan.move) {
    try {
      const r = await moveForward(db, orgId, id, plan.move, moveSource, pipelines)
      if (r.done !== 'unchanged') res.wrote.card++
    } catch (e) { err('pipeline', { code: (e as Error).message.replace(/^(place|positions read): /, '') }) }
  }
  return res
}

// ═══ DERIVED FROM THE HUB'S OWN DATA (inbox 007 and 008) ═════════════════════════════════════════════════════════
//
// booked and held from hub_booking_syncs (the University bookings the booking sync keeps, every 5 minutes), enrolled from
// the platform's payments. Same plan shape, same writer (writeBookingPlan), same card rule (cardMove) as the events route.
// Only for a REGISTRANT: a contact with at least one registration record (an ad_events lead row from one of
// REGISTRATION_SOURCES, src/lib/ads/registrations.ts; Shane's ruling Dec 7 2026, hub-ingest inbox 015). A booking never
// makes one. A booking or purchase under any email or phone of the same person (the same-person rule), or the profile on
// mastermind_user_id, counts for that one contact. An event counts when its own time is on or after first_touch_at (the
// contact_attribution row, else the earliest registration) and at most ATTRIBUTION.windowDays after it. A discovery
// booking made BEFORE the earliest registration counts only within hub_cyy.booking_lookback_days before it, and that is
// 0 when the key is absent (Shane, Dec 8 2026 ~9:00 AM ET, inbox 018): a booking made before someone registers is not a
// Choose Your Year booked call, though the person is a registrant (bookingInWindow).
// WRITES: ad_events (insert; metadata that only moves forward; the one delete of an inferred held row when a no-show mark
// arrives), contacts.tags for no_show only, the card through hub_pipeline_place. Never a contact, an attribution row,
// consent, a task, a send or an enrollment. A contact with no Choose Your Year card gets no card from here.

export const DERIVE_WRITE_TABLES = ['ad_events', 'contacts'] as const
export const DERIVE_WRITE_RPCS = ['hub_pipeline_place'] as const

const norm = (x: unknown) => String(x ?? '').trim().toLowerCase()
const DAY_MS = 86_400_000

export interface DeriveSettings { discoveryTypes: string[]; heldStatuses: string[]; now: number; lookbackDays: number }

/** hub_cyy.booking_lookback_days when the key is absent (Shane, Dec 8 2026, inbox 018). */
export const DEFAULT_BOOKING_LOOKBACK_DAYS = 0

/** Pure: hub_cyy.booking_lookback_days, a whole number of days from 0; absent or unreadable is the default (0). */
export function bookingLookbackDays(s: Partial<HubCyySettings> | null | undefined): number {
  const v = Number((s as any)?.booking_lookback_days)
  return (s as any)?.booking_lookback_days != null && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_BOOKING_LOOKBACK_DAYS
}

/** Pure: the defaults, or hub_cyy's discovery_appointment_types, held_statuses and booking_lookback_days when set. */
export function deriveSettings(s: Partial<HubCyySettings> | null | undefined, now: Date): DeriveSettings {
  const types = Array.isArray(s?.discovery_appointment_types) && s!.discovery_appointment_types!.length ? s!.discovery_appointment_types! : DISCOVERY_APPOINTMENT_TYPES
  const held = Array.isArray(s?.held_statuses) ? s!.held_statuses! : HELD_STATUSES
  return { discoveryTypes: types.map(String), heldStatuses: held.map(String), now: now.getTime(), lookbackDays: bookingLookbackDays(s) }
}

/** Pure: a discovery call type, trimmed and case ignored. */
export function isDiscoveryType(type: string | null | undefined, list: readonly string[]): boolean {
  return list.some((t) => norm(t) === norm(type))
}

/** Pure: on or after first touch and within the attribution window. */
export function inWindow(atIso: string | null | undefined, firstTouchIso: string): boolean {
  const at = Date.parse(String(atIso ?? '')), ft = Date.parse(firstTouchIso)
  if (!Number.isFinite(at) || !Number.isFinite(ft)) return false
  return at >= ft && at <= ft + ATTRIBUTION.windowDays * DAY_MS
}

export interface SyncBooking { booking_id: string; contact_id: string | null; appointment_type: string | null; status: string; starts_at: string; ends_at: string | null; made_at: string }

export type BookingClass =
  | { counts: false; reason: 'not_discovery' | 'not_a_booking' | 'unknown_status' }
  | { counts: true; cancelled: boolean; noShow: boolean; held: 'real' | 'inferred' | null }

/** Pure: when a confirmed booking counts as held by time: its end, or its start plus DEFAULT_CALL_MINUTES. */
export function heldAfter(b: Pick<SyncBooking, 'starts_at' | 'ends_at'>): number {
  const end = b.ends_at ? Date.parse(b.ends_at) : NaN
  return Number.isFinite(end) ? end : Date.parse(b.starts_at) + DEFAULT_CALL_MINUTES * 60_000
}

/**
 * Pure: what a hub_booking_syncs row is. Held comes from a held status (held_statuses, empty by default) or, for a
 * confirmed booking, from time (inferred); never for a cancelled booking and never with a no-show mark.
 */
export function classifyBooking(b: Pick<SyncBooking, 'appointment_type' | 'status' | 'starts_at' | 'ends_at'>, noShowMark: boolean, st: DeriveSettings,
  gate: AttendanceGate = null): BookingClass {
  if (!isDiscoveryType(b.appointment_type, st.discoveryTypes)) return { counts: false, reason: 'not_discovery' }
  const status = norm(b.status)
  if (NOT_A_BOOKING_STATUSES.includes(status)) return { counts: false, reason: 'not_a_booking' }
  const real = st.heldStatuses.map(norm).includes(status)
  // a confirmed Zoom call (src/lib/bookings/attendance.ts): a missed verdict is a no-show, a held verdict is real, and
  // while it waits nothing is inferred (inbox 021, Shane Dec 11 2026)
  const noShow = noShowMark || NO_SHOW_STATUSES.includes(status) || gate === 'missed'
  const cancelled = CANCELLED_STATUSES.includes(status)
  const confirmed = CONFIRMED_STATUSES.includes(status)
  if (!real && !noShow && !cancelled && !confirmed) return { counts: false, reason: 'unknown_status' }
  let held: 'real' | 'inferred' | null = null
  if (!cancelled && !noShow) {
    if (real || (confirmed && gate === 'held')) held = 'real'
    else if (confirmed && gate !== 'waiting' && st.now >= heldAfter(b)) held = 'inferred'
  }
  return { counts: true, cancelled, noShow, held }
}

export interface AttributedContact {
  id: string; firstTouchAt: string; tags: string[] | null; card: string | null; created_at: string
  email: string | null; phone: string | null; custom_fields?: unknown; mastermind_user_id?: string | null
  /** the earliest registration record's time (registrations.ts), or null */
  registeredAt?: string | null
}

/**
 * Pure: a discovery booking's time counts for this registrant. Made before their earliest registration: only within
 * lookbackDays before it (hub_cyy.booking_lookback_days; 0 by default, so never). Otherwise: inside the window from first
 * touch (inWindow). So a booking made before the sign-up never counts at the default, even when the first touch is the
 * booking itself.
 */
export function bookingInWindow(atIso: string | null | undefined, person: Pick<AttributedContact, 'firstTouchAt' | 'registeredAt'>,
  lookbackDays: number = DEFAULT_BOOKING_LOOKBACK_DAYS): boolean {
  const at = Date.parse(String(atIso ?? '')), reg = Date.parse(String(person.registeredAt ?? ''))
  if (Number.isFinite(at) && Number.isFinite(reg) && at < reg) return inLookback(atIso, person.registeredAt, lookbackDays)
  return inWindow(atIso, person.firstTouchAt)
}

/** Pure: before the earliest registration and at most lookbackDays before it. No registration, or 0 days: false. */
export function inLookback(atIso: string | null | undefined, registeredIso: string | null | undefined, days: number = DEFAULT_BOOKING_LOOKBACK_DAYS): boolean {
  const at = Date.parse(String(atIso ?? '')), reg = Date.parse(String(registeredIso ?? ''))
  if (!Number.isFinite(at) || !Number.isFinite(reg)) return false
  return at < reg && at >= reg - days * DAY_MS
}

/** A registration record as the derivation reads it. */
export interface DeriveRegistration { contact_id: string; at: string; source: string; event?: string | null }

/**
 * Pure: who the derivation counts for. A contact is in it when it has at least one registration record (event lead, a
 * REGISTRATION_SOURCES source); first touch is its attribution row's first_touch_at, else the earliest registration.
 * A contact with only an attribution row (a booking's, an import's) is not in it: a booking alone is never a registration.
 */
export function registrantFirstTouches(attribution: ReadonlyArray<{ contact_id: string; first_touch_at: string }>,
  registrations: readonly DeriveRegistration[]): Map<string, { firstTouchAt: string; registeredAt: string }> {
  const reg = new Map<string, string>()
  for (const r of registrations) {
    if ((r.event ?? REGISTRATION_EVENT) !== REGISTRATION_EVENT || !(REGISTRATION_SOURCES as readonly string[]).includes(r.source)) continue
    if (!Number.isFinite(Date.parse(r.at))) continue
    const had = reg.get(r.contact_id)
    if (!had || Date.parse(r.at) < Date.parse(had)) reg.set(r.contact_id, r.at)
  }
  const ft = new Map(attribution.map((a) => [a.contact_id, a.first_touch_at]))
  const out = new Map<string, { firstTouchAt: string; registeredAt: string }>()
  reg.forEach((at, id) => out.set(id, { firstTouchAt: ft.get(id) ?? at, registeredAt: at }))
  return out
}
export interface Who { id?: string | null; merged_into_id?: string | null; email?: string | null; phone?: string | null; custom_fields?: unknown; user_id?: string | null }

/** Pure: every key of every attributed contact (its id, its profile id, its emails and phone) to the OLDEST holder. */
export function familyIndex(people: AttributedContact[]): Map<string, AttributedContact> {
  const ix = new Map<string, AttributedContact>()
  const sorted = people.slice().sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1))
  for (const c of sorted) {
    const keys = [`c:${c.id}`, ...(c.mastermind_user_id ? [`u:${c.mastermind_user_id}`] : []), ...personKeys(c as any)]
    for (const k of keys) if (!ix.has(k)) ix.set(k, c)
  }
  return ix
}

/** Pure: the attributed contact this booking's contact or this buyer belongs to, by id, merge, profile, email or phone. */
export function familyOf(ix: Map<string, AttributedContact>, w: Who): AttributedContact | null {
  const keys = [w.id ? `c:${w.id}` : '', w.merged_into_id ? `c:${w.merged_into_id}` : '', w.user_id ? `u:${w.user_id}` : '', ...personKeys(w as any)]
  for (const k of keys) if (k && ix.has(k)) return ix.get(k)!
  return null
}

export interface ExistingRow { id: string; event: string; external_id: string | null; metadata: Record<string, unknown> }
export interface DerivedPlan extends BookingPlan {
  contactId: string
  ref: string
  heldKind: 'real' | 'inferred' | null
  noShowMark: boolean
  /** a no-show removed an inferred held row while the card already sits at Discovery Held (it stays: forward only) */
  heldCardStays: boolean
  noCard: boolean
}
interface Ctx { orgId: string; routeKeys: string[]; stageIds: Partial<Record<PipelineStageName, string>>; lookbackDays?: number }

function finish(p: Omit<DerivedPlan, 'duplicate'>): DerivedPlan {
  const duplicate = !p.inserts.length && !p.bookedPatch && !p.tagsToAdd.length && !p.move && !(p.rowPatches ?? []).length && !(p.deleteInferredHeld ?? []).length
  return { ...p, duplicate }
}

/** Pure: what one counted discovery booking writes for its attributed contact, given the rows already there. */
export function planDerivedBooking(b: SyncBooking, cls: Extract<BookingClass, { counts: true }>, person: AttributedContact, existing: ExistingRow[], c: Ctx): DerivedPlan | null {
  if (!bookingInWindow(b.made_at, person, c.lookbackDays)) return null
  const ext = bookingExternalId(b.booking_id)
  const mine = existing.filter((r) => r.external_id === ext)
  const bookedRow = mine.find((r) => r.event === 'booked'), heldRow = mine.find((r) => r.event === 'held')
  const inserts: Array<Record<string, unknown>> = []
  let bookedPatch: BookingPlan['bookedPatch'] = null
  const rowPatches: Array<{ id: string; metadata: Record<string, unknown> }> = [], deleteInferredHeld: string[] = []
  const row = (event: 'booked' | 'held', at: string, metadata: Record<string, unknown>) =>
    ({ org_id: c.orgId, event, at, value: null, source: BOOKING_SYNC_SOURCE, external_id: ext, metadata })

  if (!bookedRow) {
    inserts.push(row('booked', b.made_at, { scheduled_for: b.starts_at, appointment_type: b.appointment_type,
      ...(cls.cancelled ? { cancelled: true } : {}), ...(cls.noShow ? { no_show: true } : {}) }))
  } else {
    // metadata only moves forward: a mark once set is never removed
    const m = { ...bookedRow.metadata }
    let changed = false
    if (cls.cancelled && m.cancelled !== true) { m.cancelled = true; changed = true }
    if (cls.noShow && m.no_show !== true) { m.no_show = true; changed = true }
    const cur = Date.parse(String(m.rescheduled_to ?? m.scheduled_for ?? ''))
    if (Number.isFinite(cur) && Date.parse(b.starts_at) !== cur) { m.rescheduled_to = b.starts_at; m.reschedules = (Number(m.reschedules) || 0) + 1; changed = true }
    if (changed) bookedPatch = { id: bookedRow.id, metadata: m }
  }

  const heldIn = !!cls.held && bookingInWindow(b.starts_at, person, c.lookbackDays)
  if (heldIn && !heldRow) inserts.push(row('held', b.starts_at, cls.held === 'inferred' ? { inferred: true, basis: 'confirmed_and_past' } : {}))
  if (heldRow && heldRow.metadata.inferred === true && cls.held === 'real') rowPatches.push({ id: heldRow.id, metadata: clearInferred(heldRow.metadata) })
  let heldCardStays = false
  if (cls.noShow && heldRow && heldRow.metadata.inferred === true) { deleteInferredHeld.push(heldRow.id); heldCardStays = person.card === 'Discovery Held' }

  const tagsToAdd = cls.noShow && !(person.tags ?? []).includes(TAGS.noShow) ? [TAGS.noShow] : []
  const target: PipelineStageName | null = heldIn ? 'Discovery Held' : cls.cancelled || cls.noShow ? null : 'Discovery Booked'
  const noCard = person.card === null
  const { move, moveSkipped } = target && !noCard ? cardMove(person.card, target, c.routeKeys, c.stageIds) : { move: null, moveSkipped: null }
  if (moveSkipped) {
    const own = inserts.find((r) => r.event === (target === 'Discovery Held' ? 'held' : 'booked'))
    if (own) own.metadata = { ...(own.metadata as Record<string, unknown>), stage_move_skipped: moveSkipped }
  }
  return finish({ contactId: person.id, ref: ext, create: null, attribution: null, fillAnswers: null, tagsToAdd, inserts, bookedPatch,
    move, moveSkipped, rowPatches, deleteInferredHeld, heldKind: heldIn && !heldRow ? cls.held : null, noShowMark: cls.noShow, heldCardStays, noCard })
}

export interface PlatformPayment { id: string; participant_id: string | null; amount_cents: number | null; amount_refunded_cents: number | null; status: string | null; description: string | null; paid_at: string | null; created_at: string }
export type PurchaseSkip = 'not_phase1' | 'not_paid' | 'outside_window'

/** Pure: a Phase 1 purchase that is paid (no comp, no full refund) and inside the window writes one enrolled row. */
export function planDerivedPurchase(p: PlatformPayment, person: AttributedContact, existing: ExistingRow[], c: Ctx): DerivedPlan | PurchaseSkip {
  if (!isPhase1Product(p.description)) return 'not_phase1'
  const net = paidNetCents(p)
  if (net <= 0) return 'not_paid'
  const at = p.paid_at ?? p.created_at
  if (!inWindow(at, person.firstTouchAt)) return 'outside_window'
  const ext = paymentExternalId(p.id)
  const has = existing.some((r) => r.event === 'enrolled' && r.external_id === ext)
  const inserts = has ? [] : [{ org_id: c.orgId, event: 'enrolled', at, value: net / 100, source: PLATFORM_SYNC_SOURCE, external_id: ext,
    metadata: { product: String(p.description ?? '').replace(/^Paywall:\s*/i, '').trim() } }]
  const noCard = person.card === null
  const { move, moveSkipped } = noCard ? { move: null, moveSkipped: null } : cardMove(person.card, 'Enrolled', c.routeKeys, c.stageIds)
  if (moveSkipped && inserts[0]) inserts[0].metadata = { ...inserts[0].metadata, stage_move_skipped: moveSkipped } as any
  return finish({ contactId: person.id, ref: ext, create: null, attribution: null, fillAnswers: null, tagsToAdd: [], inserts, bookedPatch: null,
    move, moveSkipped, rowPatches: [], deleteInferredHeld: [], heldKind: null, noShowMark: false, heldCardStays: false, noCard })
}

// ─── Database: the derivation ────────────────────────────────────────────────────────────────────────────────────

export interface DeriveSummary {
  bookingsRead: number
  types: Record<string, { count: number; counted: boolean }>
  statuses: Record<string, { count: number; counted: boolean }>
  notDiscovery: number; notABooking: number; unknownStatus: number
  matched: number; unmatched: number; insideWindow: number; outsideWindow: number
  booked: number; heldReal: number; heldInferred: number; noShowMarks: number; inferredHeldRemoved: number; heldCardsStay: number
  enrolled: number; metadataUpdates: number
  cardsToMove: number; movesSkipped: number; noCard: number; alreadyDone: number
  purchasesRead: number; phase1Paid: number; compsOrRefunded: number; purchasesMatched: number; purchasesOutsideWindow: number
}
export interface Derivation { problem: BookingProblem | 'attribution_unreadable' | null; summary: DeriveSummary; plans: DerivedPlan[]; hash: string; settings: DeriveSettings }

const emptySummary = (): DeriveSummary => ({ bookingsRead: 0, types: {}, statuses: {}, notDiscovery: 0, notABooking: 0, unknownStatus: 0, matched: 0, unmatched: 0,
  insideWindow: 0, outsideWindow: 0, booked: 0, heldReal: 0, heldInferred: 0, noShowMarks: 0, inferredHeldRemoved: 0, heldCardsStay: 0, enrolled: 0,
  metadataUpdates: 0, cardsToMove: 0, movesSkipped: 0, noCard: 0, alreadyDone: 0, purchasesRead: 0, phase1Paid: 0, compsOrRefunded: 0, purchasesMatched: 0, purchasesOutsideWindow: 0 })

async function pagedRead<T>(q: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string } | null }>, what: string): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q(from, from + 999)
    if (error) throw fail(what, error)
    out.push(...((data ?? []) as T[]))
    if (((data ?? []) as unknown[]).length < 1000) break
  }
  return out
}
const inChunks = async <T,>(ids: string[], q: (ch: string[]) => PromiseLike<{ data: unknown; error: { code?: string } | null }>, what: string): Promise<T[]> => {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await q(ids.slice(i, i + 200))
    if (error) throw fail(what, error)
    out.push(...((data ?? []) as T[]))
  }
  return out
}

/** Reads everything and plans every booking and purchase. Writes nothing. */
export async function planDerivation(db: SupabaseClient, orgId: string, now = new Date()): Promise<Derivation> {
  const summary = emptySummary()
  const { data: setRow, error: sErr } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', activeSettingsKey()).maybeSingle()
  if (sErr) throw fail('org_settings', sErr)
  const st = deriveSettings(((setRow as any)?.setting_value ?? null) as Partial<HubCyySettings> | null, now)
  const empty = (problem: Derivation['problem']): Derivation => ({ problem, summary, plans: [], hash: '', settings: st })
  const pipelines = await loadPipelines(db, orgId)
  const cyy = cyyPipeline(pipelines)
  if (!cyy) return empty('pipeline_missing')

  // the registrants (a registration record each), with their first touch and their cards. A university_booking row is
  // not a Choose Your Year first touch; membership is a registration record.
  const attr = await pagedRead<{ contact_id: string; first_touch_at: string }>((a, b) =>
    db.from('contact_attribution').select('contact_id, first_touch_at').eq('org_id', orgId).neq('source', BOOKING_ATTRIBUTION_SOURCE).order('contact_id').range(a, b), 'contact_attribution')
  const regs = await pagedRead<DeriveRegistration>((a, b) => db.from('ad_events').select('contact_id, at, source, event, metadata').eq('org_id', orgId)
    .eq('event', REGISTRATION_EVENT).in('source', [...REGISTRATION_SOURCES]).order('id').range(a, b), 'ad_events')
  // this campaign's registrants only; a later campaign counts from its own sign-up, not the person's first touch
  const key = activeCampaignKey() ?? FIRST_CAMPAIGN_KEY
  const ft = registrantFirstTouches(key === FIRST_CAMPAIGN_KEY ? attr : [], regs.filter((r) => campaignOfRecord((r as { metadata?: unknown }).metadata) === key))
  // a booking or purchase belongs to the campaign of the person's latest sign-up before it
  const allRegs = registrationsByContact(regs)
  const elsewhere = (id: string, at: string | null | undefined) => { const o = ownerAt(allRegs.get(id), at); return o !== null && o !== key }
  const cs = await inChunks<any>(Array.from(ft.keys()), (ch) => db.from('contacts').select('id, email, phone, custom_fields, tags, mastermind_user_id, created_at, merged_into_id').in('id', ch), 'contacts')
  const pos = await inChunks<any>(cs.map((c) => c.id), (ch) => db.from('contact_pipeline_positions').select('contact_id, stage_id').eq('pipeline_id', cyy.pipeline.id).in('contact_id', ch), 'positions')
  const card = new Map(pos.map((r) => [r.contact_id, cyy.pipeline.stages.find((s) => s.id === r.stage_id)?.name ?? '?']))
  const people: AttributedContact[] = cs.filter((c) => !c.merged_into_id).map((c) => ({ id: c.id, firstTouchAt: ft.get(c.id)!.firstTouchAt,
    registeredAt: ft.get(c.id)!.registeredAt, tags: c.tags, card: card.get(c.id) ?? null,
    created_at: c.created_at, email: c.email, phone: c.phone, custom_fields: c.custom_fields, mastermind_user_id: c.mastermind_user_id }))
  const ix = familyIndex(people)

  // the bookings (hub_booking_syncs.org_id is the booking's org, so they are matched by person, not by org)
  const books = await pagedRead<any>((a, b) => db.from('hub_booking_syncs').select('booking_id, contact_id, appointment_type, status, starts_at, ends_at, first_synced_at')
    .not('contact_id', 'is', null).order('booking_id').range(a, b), 'hub_booking_syncs')
  summary.bookingsRead = books.length
  const bookIds = books.map((b) => String(b.booking_id))
  const made = new Map<string, string>()
  try {
    for (const r of await inChunks<any>(bookIds, (ch) => db.from('nr_bookings').select('id, created_at').in('id', ch), 'nr_bookings')) made.set(r.id, r.created_at)
  } catch (e) { console.warn(`[ads-events] nr_bookings created_at unreadable, using first_synced_at: ${(e as Error).message}`) }
  const attendance = await loadAttendanceFacts(db, books.filter((b) => b.status === 'confirmed').map((b) => String(b.booking_id)))
  const marks = new Set((await inChunks<any>(bookIds, (ch) => db.from('hub_lifecycle_events').select('source_id').eq('org_id', orgId)
    .eq('event_type', 'booking_no_show').in('source_id', ch), 'hub_lifecycle_events')).map((r) => String(r.source_id)))
  const bookContacts = new Map((await inChunks<any>(Array.from(new Set(books.map((b) => String(b.contact_id)))), (ch) =>
    db.from('contacts').select('id, email, phone, custom_fields, mastermind_user_id, merged_into_id').in('id', ch), 'contacts')).map((c) => [c.id, c]))

  // the purchases
  const pays = await pagedRead<PlatformPayment>((a, b) => db.from('payments').select('id, participant_id, amount_cents, amount_refunded_cents, status, description, paid_at, created_at')
    .in('status', ['succeeded', 'partially_refunded', 'refunded']).order('id').range(a, b), 'payments')
  const profs = new Map((await inChunks<any>(Array.from(new Set(pays.map((p) => p.participant_id).filter(Boolean) as string[])), (ch) =>
    db.from('profiles').select('id, email').in('id', ch), 'profiles')).map((p) => [p.id, p]))

  const { data: routes, error: rErr } = await db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true)
  if (rErr) throw fail('campaign_routes', rErr)
  const c: Ctx = { orgId, routeKeys: ((routes ?? []) as any[]).map((r) => String(r.source_key)), stageIds: Object.fromEntries(Array.from(cyy.stages.entries()).map(([n, s]) => [n, s.id])), lookbackDays: st.lookbackDays }

  // plan the bookings
  const want = new Set<string>()
  const matchedBook: Array<{ b: SyncBooking; cls: Extract<BookingClass, { counts: true }>; person: AttributedContact }> = []
  for (const r of books) {
    const b: SyncBooking = { booking_id: String(r.booking_id), contact_id: r.contact_id, appointment_type: r.appointment_type, status: r.status,
      starts_at: r.starts_at, ends_at: r.ends_at, made_at: made.get(String(r.booking_id)) ?? r.first_synced_at }
    const cls = classifyBooking(b, marks.has(b.booking_id), st, attendanceGate(b, attendance.get(b.booking_id), st.now))
    const tName = String(r.appointment_type ?? ''), sName = String(r.status ?? '')
    summary.types[tName] = { count: (summary.types[tName]?.count ?? 0) + 1, counted: isDiscoveryType(tName, st.discoveryTypes) }
    const statusCounted = !NOT_A_BOOKING_STATUSES.includes(norm(sName)) && [...CONFIRMED_STATUSES, ...CANCELLED_STATUSES, ...NO_SHOW_STATUSES, ...st.heldStatuses.map(norm)].includes(norm(sName))
    summary.statuses[sName] = { count: (summary.statuses[sName]?.count ?? 0) + 1, counted: statusCounted }
    if (!cls.counts) { if (cls.reason === 'not_discovery') summary.notDiscovery++; else if (cls.reason === 'not_a_booking') summary.notABooking++; else summary.unknownStatus++; continue }
    const bc = bookContacts.get(String(r.contact_id))
    const person = familyOf(ix, { id: r.contact_id, merged_into_id: bc?.merged_into_id, email: bc?.email, phone: bc?.phone, custom_fields: bc?.custom_fields, user_id: bc?.mastermind_user_id })
    if (!person) { summary.unmatched++; continue }
    if (elsewhere(person.id, b.made_at)) { summary.unmatched++; continue }
    summary.matched++
    want.add(person.id)
    matchedBook.push({ b, cls, person })
  }
  const purchases: Array<{ p: PlatformPayment; person: AttributedContact }> = []
  for (const p of pays) {
    summary.purchasesRead++
    if (!isPhase1Product(p.description)) continue
    if (paidNetCents(p) <= 0) { summary.compsOrRefunded++; continue }
    summary.phase1Paid++
    const prof = p.participant_id ? profs.get(p.participant_id) : null
    const person = familyOf(ix, { user_id: p.participant_id, email: prof?.email ?? null })
    if (!person || elsewhere(person.id, p.paid_at ?? p.created_at)) continue
    summary.purchasesMatched++
    want.add(person.id)
    purchases.push({ p, person })
  }

  const existing = await inChunks<any>(Array.from(want), (ch) => db.from('ad_events').select('id, contact_id, event, external_id, metadata')
    .in('contact_id', ch).in('event', ['booked', 'held', 'enrolled']), 'ad_events')
  const rowsOf = new Map<string, ExistingRow[]>()
  for (const r of existing) rowsOf.set(r.contact_id, [...(rowsOf.get(r.contact_id) ?? []), { id: r.id, event: r.event, external_id: r.external_id, metadata: r.metadata ?? {} }])

  const plans: DerivedPlan[] = []
  for (const m of matchedBook) {
    const p = planDerivedBooking(m.b, m.cls, m.person, rowsOf.get(m.person.id) ?? [], c)
    if (!p) { summary.outsideWindow++; continue }
    summary.insideWindow++
    plans.push(p)
  }
  for (const x of purchases) {
    const p = planDerivedPurchase(x.p, x.person, rowsOf.get(x.person.id) ?? [], c)
    if (p === 'outside_window') { summary.purchasesOutsideWindow++; continue }
    if (typeof p === 'string') continue
    plans.push(p)
  }
  const moving = new Set<string>(), noCard = new Set<string>()
  for (const p of plans) {
    if (p.duplicate) { summary.alreadyDone++; continue }
    for (const r of p.inserts) {
      if (r.event === 'booked') summary.booked++
      else if (r.event === 'enrolled') summary.enrolled++
      else if (r.event === 'held') { if ((r.metadata as any)?.inferred) summary.heldInferred++; else summary.heldReal++ }
    }
    if (p.noShowMark && (p.tagsToAdd.length || p.bookedPatch || p.inserts.some((r) => (r.metadata as any)?.no_show))) summary.noShowMarks++
    summary.inferredHeldRemoved += (p.deleteInferredHeld ?? []).length
    if (p.heldCardStays) summary.heldCardsStay++
    summary.metadataUpdates += (p.bookedPatch ? 1 : 0) + (p.rowPatches ?? []).length
    if (p.move) moving.add(p.contactId)
    if (p.moveSkipped) summary.movesSkipped++
    if (p.noCard) noCard.add(p.contactId)
  }
  summary.cardsToMove = moving.size
  summary.noCard = noCard.size
  const hash = createHash('sha256').update(JSON.stringify(plans.filter((p) => !p.duplicate).map((p) => [p.contactId, p.ref, p.inserts, p.bookedPatch,
    p.rowPatches, p.deleteInferredHeld, p.tagsToAdd, p.move]))).digest('hex')
  return { problem: null, summary, plans, hash, settings: st }
}

export interface DeriveWriteResult { events: number; patched: number; deleted: number; tags: number; cards: number; errors: Array<{ ref: string; step: string; code: string }> }

/** Writes every plan that writes something, through the one writer the events route uses. */
export async function writeDerivation(db: SupabaseClient, orgId: string, d: Derivation): Promise<DeriveWriteResult> {
  if (d.problem) throw new Error('derivation is not allowed to write')
  const out: DeriveWriteResult = { events: 0, patched: 0, deleted: 0, tags: 0, cards: 0, errors: [] }
  const pipelines = await loadPipelines(db, orgId)
  for (const p of d.plans) {
    if (p.duplicate) continue
    const r = await writeBookingPlan(db, orgId, p, p.contactId, 'derived', pipelines, 'ads_events_derive')
    out.events += r.wrote.events; out.patched += r.wrote.patched; out.deleted += r.wrote.deleted; out.tags += r.wrote.tags; out.cards += r.wrote.card
    for (const e of r.errors) out.errors.push({ ref: p.ref, ...e })
  }
  return out
}
