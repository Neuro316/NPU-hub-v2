// src/lib/bookings/sync.ts
// Build 1: University bookings into Hub pipelines (docs/plans/hub-booking-routes-rulings.md).
//
// Every booking whose appointment type has a row in nr_booking_pipeline_routes is synced
// once, keyed on the booking id (hub_booking_syncs):
//   first sight  find the contact by email, then phone (the duplicate sweep's rules),
//                or create it (source university_booking) when the route allows; place it
//                at the route's stage in the route's pipeline only (contact_pipeline_positions),
//                never backward when the route says so; store the answers; timeline entry
//   later runs   a new time (reschedule) or a cancellation rewrites the stored booking
//                and adds a timeline entry. A cancellation never moves the stage.
//   completed    once the call's end has passed and it was held (confirmed or arrived; a confirmed Zoom call
//                once its Zoom verdict is held, src/lib/bookings/attendance.ts), the
//                contact moves forward to the type's completed stage in the same pipeline
//                (org_settings 'booking_completed_stages'), once, with a timeline entry
//   answers      phone and "how did you hear about us" fill the contact's field only where
//                it is blank, never overwrite
//   old rows     a row recorded as other_pipeline (before multi-pipeline placement) is placed
//                once more in the route's pipeline
//   attribution  a confirmed discovery booking (a lead route in 'hub_booking_type_routes') stores its ad source
//                from nr_bookings.attribution on the contact (src/lib/ads/booking-attribution.ts, inbox 013 and
//                014): first touch only when the contact has no row, the latest touch only from a newer booking
// Platform tables are read only. Logs and run details carry ids, counts and codes, never
// names, addresses or answers.
import { recordOptOutDefaultEmail } from '@/lib/marketing/opt-out-default'
import type { SupabaseClient } from '@supabase/supabase-js'
import { findContactByPhoneNormalized } from '@/lib/crm-server'
import { isUsableEmail } from '@/lib/contacts/match'
import { loadPipelines, placeContact } from '@/lib/pipelines/positions'
import { answerFill, answerList, bookingComplete, completedStageFor, placementOf, routeStage, type Pipeline, type Placement } from './placement'
import { loadLapsedConfigs, onHold } from './lapsed'
import { parseConfig, parseTypeRoutes } from '@/lib/lifecycle/rules'
import { attendanceGate, loadAttendanceFacts } from './attendance'
import {
  BOOKING_ATTRIBUTION_SOURCE, LATEST_SELECT, discoveryTypeIds, planBookingTouch, readBookingTouch, writeBookingTouch,
} from '@/lib/ads/booking-attribution'

/** Bookings changed within this window are looked at on each run. */
const LOOKBACK_DAYS = 30
const MAX_BOOKINGS = 500

export interface Route {
  /** nr_booking_pipeline_routes.id; null for a Hub route (org_settings 'hub_booking_type_routes') */
  id: string | null
  appointment_type_id: string
  org_id: string
  pipeline_id: string
  pipeline_name: string | null
  stage_name: string
  move_earlier_stages_only: boolean
  create_contact_if_missing: boolean
}

interface Booking {
  id: string
  org_id: string
  appointment_type_id: string
  participant_id: string | null
  lead_id: string | null
  starts_at: string
  ends_at: string | null
  status: string
  timezone_booked: string | null
  intake_answers: Record<string, unknown> | null
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&')

function splitName(name: string | null | undefined) {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean)
  return { first_name: parts[0] || 'Guest', last_name: parts.slice(1).join(' ') }
}

function when(iso: string, tz: string | null) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'America/New_York', year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(new Date(iso))
  } catch {
    return new Date(iso).toISOString()
  }
}

/** Guest details: the booking lead, else the linked participant's profile. */
async function guestFor(db: SupabaseClient, b: Booking) {
  if (b.lead_id) {
    const { data } = await db.from('nr_booking_leads').select('name, email, phone, linked_participant_id').eq('id', b.lead_id).maybeSingle()
    if (data) return { name: data.name as string, email: data.email as string | null, phone: data.phone as string | null }
  }
  if (b.participant_id) {
    const { data } = await db.from('profiles').select('full_name, email, phone').eq('id', b.participant_id).maybeSingle()
    if (data) return { name: data.full_name as string | null, email: data.email as string | null, phone: data.phone as string | null }
  }
  return null
}

const CONTACT_COLS = 'id, org_id, merged_into_id'

export async function findContact(db: SupabaseClient, orgId: string, email: string | null, phone: string | null) {
  if (email && isUsableEmail(email)) {
    const { data } = await db.from('contacts').select(CONTACT_COLS)
      .eq('org_id', orgId).ilike('email', escapeLike(email.trim())).is('merged_into_id', null)
      .order('created_at', { ascending: true }).limit(1)
    if (data?.[0]) return data[0]
  }
  if (phone && phone.replace(/\D/g, '').length >= 10) {
    const c = await findContactByPhoneNormalized(db, orgId, phone)
    if (c && !c.merged_into_id) return { id: c.id, org_id: c.org_id, merged_into_id: null }
  }
  return null
}

/** The contact a stored sync points at, following a merge. */
async function liveContact(db: SupabaseClient, id: string) {
  let cur = id
  for (let i = 0; i < 5; i++) {
    const { data } = await db.from('contacts').select('id, merged_into_id').eq('id', cur).maybeSingle()
    if (!data) return null
    if (!data.merged_into_id) return data.id as string
    cur = data.merged_into_id
  }
  return null
}

async function timeline(db: SupabaseClient, orgId: string, contactId: string, event_type: string, title: string, description: string, metadata: Record<string, unknown>) {
  const { error } = await db.from('contact_timeline').insert({
    org_id: orgId, contact_id: contactId, event_type, title, description, metadata,
    source_table: 'nr_bookings', source_id: metadata.booking_id as string, actor_type: 'system',
    occurred_at: new Date().toISOString(),
  })
  if (error) console.error(`[booking-sync] timeline ${event_type} failed: ${error.code ?? 'unknown'}`)
}

/**
 * Places the contact at the route's stage in that pipeline only (hub_pipeline_place writes the timeline history),
 * then its deal row, keyed on the pipeline's legacy key. Other pipelines the contact is in are untouched.
 */
async function place(db: SupabaseClient, orgId: string, contactId: string, pipeline: Pipeline, stageId: string, route: Route): Promise<Placement> {
  const result = await placeContact(db, contactId, stageId, route.move_earlier_stages_only, `booking_route:${route.id ?? 'hub'}`)
  const placement = placementOf(result)
  if (placement === 'none') console.warn(`[booking-sync] route ${route.id} placed nothing: ${result.reason ?? 'unknown'}`)
  if (placement !== 'entered' && placement !== 'moved') return placement
  const now = new Date().toISOString()
  const row: Record<string, unknown> = { org_id: orgId, contact_id: contactId, pipeline_key: pipeline.key, stage_changed_at: now, won_at: null, lost_at: null, updated_at: now }
  if (placement === 'entered') row.entered_at = now
  const { error: dErr } = await db.from('hub_pipeline_deals').upsert(row, { onConflict: 'contact_id,pipeline_key' })
  if (dErr) console.error(`[booking-sync] deal row failed: ${dErr.code ?? 'unknown'}`)
  return placement
}

/** Fills the contact's blank phone and how-heard fields from the answers. Each write is guarded on the field still
 *  being blank, so a value typed meanwhile is never overwritten. Returns the fields filled (names only). */
async function fillBlanks(db: SupabaseClient, contactId: string, questions: unknown, answers: Record<string, unknown> | null): Promise<string[]> {
  const { data: c } = await db.from('contacts').select('phone, how_heard_about_us').eq('id', contactId).maybeSingle()
  if (!c) return []
  const patch = answerFill(questions, answers, c as any)
  const filled: string[] = []
  for (const [field, value] of Object.entries(patch)) {
    const { data, error } = await db.from('contacts').update({ [field]: value, updated_at: new Date().toISOString() })
      .eq('id', contactId).or(`${field}.is.null,${field}.eq.`).select('id')
    if (error) console.error(`[booking-sync] fill ${field} failed: ${error.code ?? 'unknown'}`)
    else if (data?.length) filled.push(field)
  }
  return filled
}

/**
 * The Hub's own routes, from every org whose lifecycle mode is LIVE. In dry_run or off this is empty, so the sync
 * behaves exactly as before and the University's route rows decide.
 */
async function hubRoutes(db: SupabaseClient): Promise<Map<string, { kind: 'lead'; route: Route } | { kind: 'activity' }>> {
  const out = new Map<string, { kind: 'lead'; route: Route } | { kind: 'activity' }>()
  const { data, error } = await db.from('org_settings').select('org_id, setting_key, setting_value')
    .in('setting_key', ['hub_lifecycle', 'hub_booking_type_routes'])
  if (error) throw new Error(`hub routes ${error.code ?? 'unknown'}`)
  const rows = (data ?? []) as Array<{ org_id: string; setting_key: string; setting_value: unknown }>
  for (const life of rows.filter(r => r.setting_key === 'hub_lifecycle')) {
    if (parseConfig(life.org_id, life.setting_value).mode !== 'live') continue
    const raw = rows.find(r => r.org_id === life.org_id && r.setting_key === 'hub_booking_type_routes')?.setting_value
    for (const [typeId, r] of Array.from(parseTypeRoutes(raw).entries())) {
      if (r.kind === 'activity') { out.set(typeId, { kind: 'activity' }); continue }
      out.set(typeId, { kind: 'lead', route: {
        id: null, appointment_type_id: typeId, org_id: life.org_id, pipeline_id: r.pipeline!, pipeline_name: null,
        stage_name: r.stage!, move_earlier_stages_only: true, create_contact_if_missing: true,
      } })
    }
  }
  return out
}

export interface SyncCounts {
  routes: number; seen: number; created_contacts: number; matched_contacts: number
  synced: number; rescheduled: number; cancelled: number; completed: number; replaced: number; skipped: number; failed: number
  /** attribution rows written (insert, latest or fill) */
  attributed: number
}

/** Discovery appointment type ids by org: the lead routes of every org's 'hub_booking_type_routes', whatever its mode. */
async function discoveryTypesByOrg(db: SupabaseClient): Promise<Map<string, Set<string>>> {
  const { data, error } = await db.from('org_settings').select('org_id, setting_value').eq('setting_key', 'hub_booking_type_routes')
  if (error) throw new Error(`discovery types ${error.code ?? 'unknown'}`)
  return new Map(((data ?? []) as Array<{ org_id: string; setting_value: unknown }>).map(r => [r.org_id, discoveryTypeIds(r.setting_value)]))
}

/**
 * nr_bookings.attribution and created_at for these bookings, read apart from the main read so a project whose
 * nr_bookings has no attribution column yet still syncs (attribution is then skipped, with one line naming the code).
 */
async function bookingTouches(db: SupabaseClient, ids: string[]): Promise<Map<string, { attribution: unknown; created_at: string | null }>> {
  const out = new Map<string, { attribution: unknown; created_at: string | null }>()
  if (!ids.length) return out
  const { data, error } = await db.from('nr_bookings').select('id, attribution, created_at').in('id', ids)
  if (error) { console.warn(`[booking-sync] attribution unreadable, skipped this run: ${error.code ?? 'unknown'}`); return out }
  for (const r of (data ?? []) as any[]) out.set(String(r.id), { attribution: r.attribution ?? null, created_at: r.created_at ?? null })
  return out
}

export async function runBookingSync(db: SupabaseClient, deadline: number): Promise<SyncCounts> {
  const counts: SyncCounts = { routes: 0, seen: 0, created_contacts: 0, matched_contacts: 0, synced: 0, rescheduled: 0, cancelled: 0, completed: 0, replaced: 0, skipped: 0, failed: 0, attributed: 0 }

  const { data: routes, error: rErr } = await db.from('nr_booking_pipeline_routes')
    .select('id, appointment_type_id, org_id, pipeline_id, pipeline_name, stage_name, move_earlier_stages_only, create_contact_if_missing')
  if (rErr) throw new Error(`routes ${rErr.code ?? 'unknown'}`)
  const routeByType = new Map(((routes ?? []) as Route[]).map(r => [r.appointment_type_id, r]))
  // Hub routes (lifecycle LIVE only): a lead route replaces the University row for its type; an activity route
  // (coaching) is never synced here, because a session is activity on a client, not a lead (src/lib/lifecycle).
  for (const [typeId, r] of Array.from((await hubRoutes(db)).entries())) {
    if (r.kind === 'activity') { routeByType.delete(typeId); continue }
    routeByType.set(typeId, r.route)
  }
  counts.routes = routeByType.size
  if (!routeByType.size) return counts

  const { data: types, error: tErr } = await db.from('nr_appointment_types')
    .select('id, org_id, name, intake_questions').in('id', Array.from(routeByType.keys()))
  if (tErr) throw new Error(`types ${tErr.code ?? 'unknown'}`)
  const typeById = new Map((types ?? []).map((t: any) => [t.id, t]))

  const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString()
  const { data: bookings, error: bErr } = await db.from('nr_bookings')
    .select('id, org_id, appointment_type_id, participant_id, lead_id, starts_at, ends_at, status, timezone_booked, intake_answers')
    .in('appointment_type_id', Array.from(routeByType.keys())).gte('updated_at', since)
    .order('updated_at', { ascending: true }).limit(MAX_BOOKINGS)
  if (bErr) throw new Error(`bookings ${bErr.code ?? 'unknown'}`)
  if (!bookings?.length) return counts

  const { data: syncs, error: sErr } = await db.from('hub_booking_syncs')
    .select('booking_id, contact_id, starts_at, status, placement').in('booking_id', bookings.map(b => b.id))
  if (sErr) throw new Error(`syncs ${sErr.code ?? 'unknown'}`)
  const syncById = new Map((syncs ?? []).map((s: any) => [s.booking_id, s]))

  // ad attribution: only discovery types (by id), read once per run
  const discoveryByOrg = await discoveryTypesByOrg(db)
  const touches = await bookingTouches(db, (bookings as Booking[]).filter(b => discoveryByOrg.get(b.org_id)?.has(b.appointment_type_id.toLowerCase())).map(b => b.id))
  /** Stores the booking's ad source on the contact. A failure is counted and logged by code; the sync goes on. */
  const attribute = async (b: Booking, contactId: string) => {
    const t = touches.get(b.id)
    const types = discoveryByOrg.get(b.org_id)
    if (!t || !types) return
    const { data: existing, error } = await db.from('contact_attribution').select(LATEST_SELECT).eq('contact_id', contactId).maybeSingle()
    if (error) { console.error(`[booking-sync] attribution read failed: ${error.code ?? 'unknown'}`); return }
    const bookedAt = t.created_at ?? b.starts_at
    const plan = planBookingTouch({
      typeId: b.appointment_type_id, discoveryTypes: types, status: b.status, bookingId: b.id, bookedAt,
      touch: readBookingTouch(t.attribution), existing: (existing as any) ?? null,
    })
    const r = await writeBookingTouch(db, plan, { contact_id: contactId, org_id: b.org_id, source: BOOKING_ATTRIBUTION_SOURCE, first_touch_at: bookedAt })
    if (r.code) console.error(`[booking-sync] attribution write failed: ${r.code}`)
    else if (r.wrote) counts.attributed++
  }

  const pipelinesByOrg = new Map<string, Pipeline[]>()
  const pipelinesFor = async (orgId: string) => {
    if (!pipelinesByOrg.has(orgId)) {
      const list = await loadPipelines(db, orgId)
      pipelinesByOrg.set(orgId, list.map(p => ({ id: p.id, key: p.key, name: p.name, stages: p.stages.map(s => ({ id: s.id, name: s.name })) })))
    }
    return pipelinesByOrg.get(orgId)!
  }

  // with lapsed bookings on, a guest's unconfirmed hold is not placed as booked (lapsed.ts)
  const lapsed = await loadLapsedConfigs(db)

  const completedByOrg = new Map<string, unknown>()
  const completedFor = async (orgId: string) => {
    if (!completedByOrg.has(orgId)) {
      const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', 'booking_completed_stages').maybeSingle()
      if (error) throw new Error(`completed stages ${error.code ?? 'unknown'}`)
      completedByOrg.set(orgId, (data as any)?.setting_value ?? null)
    }
    return completedByOrg.get(orgId)
  }
  const now = new Date()
  // a confirmed Zoom call waits for its Zoom verdict before it counts as held (inbox 021, Shane Dec 11 2026)
  const attendance = await loadAttendanceFacts(db, (bookings as Booking[]).filter(b => b.status === 'confirmed').map(b => b.id))

  for (const b of bookings as Booking[]) {
    if (Date.now() > deadline) break
    counts.seen++
    const route = routeByType.get(b.appointment_type_id)
    const type = typeById.get(b.appointment_type_id)
    if (!route || !type || route.org_id !== b.org_id || type.org_id !== b.org_id) { counts.skipped++; continue }
    try {
      const prior = syncById.get(b.id)
      if (prior) {
        const moved = new Date(prior.starts_at).getTime() !== new Date(b.starts_at).getTime()
        const cancelledNow = b.status === 'cancelled' && prior.status !== 'cancelled'
        const contactId = prior.contact_id ? await liveContact(db, prior.contact_id) : null
        // a booking synced before attribution shipped, or one the events route reported first: the planner writes
        // only what is new, so a repeat run writes nothing
        if (contactId && b.status !== 'cancelled') await attribute(b, contactId)

        // a row from before multi-pipeline placement: place it once in the route's pipeline
        if (prior.placement === 'other_pipeline' && contactId && b.status !== 'cancelled') {
          const target = routeStage(await pipelinesFor(b.org_id), route)
          const placement: Placement = target.ok ? await place(db, b.org_id, contactId, target.pipeline, target.stage.id, route) : 'none'
          const { error } = await db.from('hub_booking_syncs').update({ placement, last_synced_at: new Date().toISOString() }).eq('booking_id', b.id)
          if (error) throw new Error(`replace ${error.code ?? 'unknown'}`)
          counts.replaced++
          if (target.ok && (placement === 'entered' || placement === 'moved')) {
            await timeline(db, b.org_id, contactId, 'booking_created', `Booked: ${type.name}`,
              `${when(b.starts_at, b.timezone_booked)}. Placed again: ${placement === 'entered' ? 'added to' : 'moved to'} ${target.stage.name} in ${target.pipeline.name}.`,
              { booking_id: b.id, appointment_type_id: b.appointment_type_id, route_id: route.id, starts_at: b.starts_at, placement })
          }
        }

        // the call has been held: forward to the type's completed stage, once
        const doneStage = completedStageFor(await completedFor(b.org_id), b.appointment_type_id)
        if (doneStage && contactId && bookingComplete(b, now, attendanceGate(b, attendance.get(b.id), now.getTime()))) {
          const { data: seen, error: tErr } = await db.from('contact_timeline').select('id')
            .eq('contact_id', contactId).eq('event_type', 'booking_completed').eq('source_id', b.id).limit(1)
          if (tErr) throw new Error(`completed check ${tErr.code ?? 'unknown'}`)
          if (!seen?.length) {
            const target = routeStage(await pipelinesFor(b.org_id), { pipeline_id: route.pipeline_id, stage_name: doneStage })
            const placement: Placement = target.ok
              ? await place(db, b.org_id, contactId, target.pipeline, target.stage.id, { ...route, move_earlier_stages_only: true })
              : 'none'
            if (!target.ok) console.warn(`[booking-sync] route ${route.id} completed stage: ${target.reason}`)
            counts.completed++
            const said: Record<Placement, string> = {
              entered: `Added to ${doneStage}.`, moved: `Moved to ${doneStage}.`, kept: `Stage kept: already at or past ${doneStage}.`,
              other_pipeline: '', none: `Stage not changed: ${doneStage} was not found in the route's pipeline.`,
            }
            await timeline(db, b.org_id, contactId, 'booking_completed', `Call held: ${type.name}`, `${when(b.starts_at, b.timezone_booked)}. ${said[placement]}`,
              { booking_id: b.id, appointment_type_id: b.appointment_type_id, route_id: route.id, starts_at: b.starts_at, placement })
          }
        }

        if (!moved && prior.status === b.status) continue
        const { error } = await db.from('hub_booking_syncs')
          .update({ starts_at: b.starts_at, ends_at: b.ends_at, status: b.status, contact_id: contactId, last_synced_at: new Date().toISOString() })
          .eq('booking_id', b.id)
        if (error) throw new Error(`update ${error.code ?? 'unknown'}`)
        if (!contactId) continue
        const meta = { booking_id: b.id, appointment_type_id: b.appointment_type_id, starts_at: b.starts_at, status: b.status }
        if (cancelledNow) {
          counts.cancelled++
          await timeline(db, b.org_id, contactId, 'booking_cancelled', `Booking cancelled: ${type.name}`, `Was ${when(b.starts_at, b.timezone_booked)}`, meta)
        } else if (moved) {
          counts.rescheduled++
          await timeline(db, b.org_id, contactId, 'booking_rescheduled', `Booking rescheduled: ${type.name}`,
            `From ${when(prior.starts_at, b.timezone_booked)} to ${when(b.starts_at, b.timezone_booked)}`, { ...meta, previous_starts_at: prior.starts_at })
        }
        continue
      }

      // first sight: a booking already cancelled before we saw it brings nobody in
      if (b.status === 'cancelled') { counts.skipped++; continue }
      if (b.lead_id && lapsed.get(b.org_id)?.types.has(b.appointment_type_id)) {
        // a released booking brings nobody in here (lapsed.ts places them); a held one waits for the confirmation
        const { data: lead, error: lErr } = await db.from('nr_booking_leads').select('verified_at, created_at').eq('id', b.lead_id).maybeSingle()
        if (lErr) throw new Error(`lead ${lErr.code ?? 'unknown'}`)
        if ((b.status === 'released' && !(lead as any)?.verified_at) || onHold(lead as any, now.getTime())) { counts.skipped++; continue }
      }
      const guest = await guestFor(db, b)
      if (!guest) { counts.skipped++; continue }

      let contact = await findContact(db, b.org_id, guest.email, guest.phone)
      if (contact) counts.matched_contacts++
      else if (!route.create_contact_if_missing) { counts.skipped++; continue }
      else {
        const { data, error } = await db.from('contacts').insert({
          org_id: b.org_id, ...splitName(guest.name),
          email: guest.email && isUsableEmail(guest.email) ? guest.email.trim() : null,
          phone: guest.phone || answerFill(type.intake_questions, b.intake_answers, {}).phone || null, source: 'university_booking',
        }).select(CONTACT_COLS).single()
        if (error || !data) throw new Error(`create ${error?.code ?? 'unknown'}`)
        contact = data
        counts.created_contacts++
        await recordOptOutDefaultEmail(db, data.id, 'university_booking')
      }

      const filled = await fillBlanks(db, contact.id, type.intake_questions, b.intake_answers)
      await attribute(b, contact.id)

      const target = routeStage(await pipelinesFor(b.org_id), route)
      let placement: Placement = 'none'
      if (target.ok) placement = await place(db, b.org_id, contact.id, target.pipeline, target.stage.id, route)
      else console.warn(`[booking-sync] route ${route.id} placed nothing: ${target.reason}`)
      const pipelineName = (target.ok ? target.pipeline.name : null) ?? route.pipeline_name ?? 'the pipeline'
      const stageName = target.ok ? target.stage.name : route.stage_name

      const { error: iErr } = await db.from('hub_booking_syncs').insert({
        booking_id: b.id, org_id: b.org_id, contact_id: contact.id, route_id: route.id,
        appointment_type_id: b.appointment_type_id, appointment_type: type.name,
        starts_at: b.starts_at, ends_at: b.ends_at, status: b.status,
        answers: answerList(type.intake_questions, b.intake_answers), placement,
      })
      if (iErr && iErr.code !== '23505') throw new Error(`record ${iErr.code ?? 'unknown'}`)
      if (iErr) continue
      counts.synced++
      const placed = {
        entered: `Added to ${pipelineName} at ${stageName}.`,
        moved: `Moved to ${stageName} in ${pipelineName}.`,
        kept: `Stage kept: the contact was already at or past the booking stage in ${pipelineName}.`,
        other_pipeline: 'Stage not changed: the contact is on another pipeline.',
        none: 'Stage not changed: the route\'s pipeline or stage no longer exists.',
      }[placement]
      await timeline(db, b.org_id, contact.id, 'booking_created', `Booked: ${type.name}`,
        `${when(b.starts_at, b.timezone_booked)}. ${placed}`,
        { booking_id: b.id, appointment_type_id: b.appointment_type_id, route_id: route.id, starts_at: b.starts_at, placement, filled })
    } catch (e: any) {
      counts.failed++
      console.error(`[booking-sync] booking ${b.id} failed: ${String(e?.message ?? 'error').slice(0, 60)}`)
    }
  }
  return counts
}
