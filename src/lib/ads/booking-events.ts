// src/lib/ads/booking-events.ts
// University booking events for Choose Your Year Dec 15 (inbox 006 section 3): booked, rescheduled, held, no_show and
// enrolled, posted by the University to POST /api/intake/events (UniversityBookingEvent in contract.ts).
//
// EVERY DECISION IS A PURE FUNCTION (intakeAuthorized, validateBookingEvent, resolveBookingContact, planBookingEvent)
// so scripts/ads/ingest-tamper.cjs tests them with no database. handleBookingEvent only reads, then writes what the
// plan says.
//
// WHAT IT WRITES, AND NOTHING ELSE: contacts (a booker the Hub did not know; a missing tag), contact_attribution (a
// first-touch row only when the contact has none; booking_answers only where still null), ad_events, and the card
// through hub_pipeline_place. Never consent (a booking carries none), never a send, never an enrollment. First touch is
// never changed.
//
// NO ENROLLMENT THROUGH THE CARD: a new position raises a 'stage:<id>' entry event. When an active campaign route
// listens on the target stage the card is left where it is and the event row says so (metadata.stage_move_skipped =
// the route key); /ads/calls lists those. The ad_events row and the tag are always written.
//
// Logs carry the kind, the external_id and the outcome: never the body, an email or a phone.
import { createHash, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isUsableEmail } from '@/lib/contacts/match'
import { toE164 } from '@/lib/phone'
import {
  BOOKING_EVENT_KINDS, BOOKING_EVENT_SOURCE, BOOKING_KIND_STAGE, UNIVERSITY_CONTACT_SOURCE, SETTINGS_KEY, TAGS, UTM_KEYS,
  hookFromUtm, hookTags, type UniversityBookingEvent, type PipelineStageName,
} from '@/lib/ads/contract'
import { cyyPipeline, forwardMove, moveForward } from '@/lib/pipelines/live-show'
import { loadPipelines } from '@/lib/pipelines/positions'
import { buildIndex, matchRow, liveContacts, createContact, addMissingTags, listeningRoutes, type ContactSnap } from '@/lib/ads/klaviyo-import'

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
      booking_answers: (b.booking_answers as Record<string, unknown> | null | undefined) ?? null,
      scheduled_for: s(b.scheduled_for), external_id: String(b.external_id), value: typeof b.value === 'number' ? b.value : null,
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
export type ResolvedBy = 'prior_event' | 'cid' | 'email_or_phone' | 'booking_sync' | 'new'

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
  /** the contact's attribution row, or null when it has none */
  attribution: { booking_answers: unknown } | null
  /** stage name of the contact's card in Choose Your Year Dec 15, or null */
  card: string | null
  /** this booking's booked row on this contact, or null */
  booked: { id: string; metadata: Record<string, unknown> } | null
  /** whether this booking's held and enrolled rows exist on this contact */
  has: { held: boolean; enrolled: boolean }
  /** active campaign route keys of the org */
  routeKeys: string[]
  /** stage id by name */
  stageIds: Partial<Record<PipelineStageName, string>>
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
  /** nothing to write: a repeat */
  duplicate: boolean
}

/** Pure: everything one University event writes, given what is already there. `nowIso` is the time the Hub received it. */
export function planBookingEvent(ev: UniversityBookingEvent, orgId: string, f: BookingFacts, nowIso: string): BookingPlan {
  const hook = hookFromUtm(ev.utm_content)
  const want = Array.from(new Set([TAGS.campaign, ...(f.attribution ? [] : hookTags(hook)), ...(ev.kind === 'no_show' ? [TAGS.noShow] : [])]))
  const have = f.contact?.tags ?? []
  const tagsToAdd = f.contact ? want.filter((t) => !have.includes(t)) : []
  const utm = Object.fromEntries(UTM_KEYS.map((k) => [k, ev[k] ?? null]))
  const answers = ev.booking_answers && Object.keys(ev.booking_answers).length ? ev.booking_answers : null

  const create = f.contact ? null : {
    org_id: orgId, first_name: 'Unknown', last_name: '', email: ev.email, phone: ev.phone ? toE164(ev.phone) ?? ev.phone : null,
    source: UNIVERSITY_CONTACT_SOURCE, acquisition_source: BOOKING_EVENT_SOURCE, tags: want,
  }
  const attribution = f.attribution ? null : {
    org_id: orgId, source: BOOKING_EVENT_SOURCE, platform: null, ...utm, q1: null, q2: null, qualifiers: {},
    booking_answers: answers, first_touch_at: nowIso, landed_via: null,
  }
  const fillAnswers = f.attribution && f.attribution.booking_answers == null && answers ? answers : null

  const row = (event: 'booked' | 'held' | 'enrolled', metadata: Record<string, unknown>, value: number | null = null) =>
    ({ org_id: orgId, event, at: nowIso, value, source: BOOKING_EVENT_SOURCE, external_id: ev.external_id, metadata })
  const inserts: Array<Record<string, unknown>> = []
  let bookedPatch: BookingPlan['bookedPatch'] = null

  if (!f.booked) {
    // the booked row: the real one, or (held, no_show, rescheduled or enrolled arriving first) one inferred from what is known
    const meta: Record<string, unknown> = { scheduled_for: ev.scheduled_for ?? null }
    if (ev.kind !== 'booked') { meta.inferred = true; meta.inferred_from = ev.kind }
    if (ev.kind === 'no_show') meta.no_show = true
    inserts.push(row('booked', meta))
  } else {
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
  if (ev.kind === 'enrolled' && !f.has.enrolled) inserts.push(row('enrolled', {}, ev.value ?? null))

  // the card: forward only (a Not Now card reopens for these three), and never while a route listens on the target
  let move: PipelineStageName | null = null, moveSkipped: string | null = null
  const target = BOOKING_KIND_STAGE[ev.kind]
  if (target && forwardMove(f.card, target)) {
    const stageId = f.stageIds[target]
    const hit = stageId ? listeningRoutes(f.routeKeys, [], [stageId])[0] ?? null : null
    if (hit) {
      moveSkipped = hit
      const own = inserts.find((r) => r.event === BOOKING_KIND_STAGE_EVENT[ev.kind])
      if (own) own.metadata = { ...(own.metadata as Record<string, unknown>), stage_move_skipped: hit }
    } else move = target
  }

  const duplicate = !create && !attribution && !fillAnswers && !tagsToAdd.length && !inserts.length && !bookedPatch && !move
  return { create, attribution, fillAnswers, tagsToAdd, inserts, bookedPatch, move, moveSkipped, duplicate }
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
  wrote: { contact: number; attribution: number; answers: number; tags: number; events: number; patched: number; card: number }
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
    .eq('org_id', orgId).eq('source', BOOKING_EVENT_SOURCE).eq('external_id', ev.external_id)
  if (pErr) throw fail('ad_events', pErr)
  const priorRows = (prior ?? []) as Array<{ id: string; contact_id: string; event: string; metadata: Record<string, unknown> }>

  const contacts = await liveContacts(db, orgId)
  const m = matchRow(buildIndex(contacts), ev.email, ev.phone ?? null)
  let bookingSync: string | null = null
  if (UUID.test(ev.external_id)) {
    const { data, error } = await db.from('hub_booking_syncs').select('contact_id').eq('booking_id', ev.external_id).maybeSingle()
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
      db.from('contact_attribution').select('booking_answers').eq('contact_id', contact.id).maybeSingle(),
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

  const plan = planBookingEvent(ev, orgId, {
    contact, attribution, card,
    booked: bookedRow ? { id: bookedRow.id, metadata: bookedRow.metadata ?? {} } : null,
    has: { held: mine.some((r) => r.event === 'held'), enrolled: mine.some((r) => r.event === 'enrolled') },
    routeKeys: ((routes ?? []) as any[]).map((r) => String(r.source_key)),
    stageIds: Object.fromEntries(Array.from(cyy.stages.entries()).map(([n, s]) => [n, s.id])),
  }, now.toISOString())

  return writeBookingPlan(db, orgId, plan, contact?.id ?? null, resolved.by, pipelines)
}

/** Writes one plan. A step that fails records its code; the rest still runs. */
export async function writeBookingPlan(db: SupabaseClient, orgId: string, plan: BookingPlan, contactId: string | null, by: ResolvedBy,
  pipelines?: Parameters<typeof cyyPipeline>[0]): Promise<BookingResult> {
  const res: BookingResult = { outcome: plan.duplicate ? 'duplicate' : 'written', contact: by,
    wrote: { contact: 0, attribution: 0, answers: 0, tags: 0, events: 0, patched: 0, card: 0 }, stage_move_skipped: plan.moveSkipped, errors: [] }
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
  if (plan.move) {
    try {
      const r = await moveForward(db, orgId, id, plan.move, 'university_event', pipelines)
      if (r.done !== 'unchanged') res.wrote.card++
    } catch (e) { err('pipeline', { code: (e as Error).message.replace(/^(place|positions read): /, '') }) }
  }
  return res
}
