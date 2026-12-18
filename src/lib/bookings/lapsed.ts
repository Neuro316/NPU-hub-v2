// src/lib/bookings/lapsed.ts
// A discovery call time picked but never confirmed by email (hub-ingest, coordinator Dec 17 2026; Shane said yes at
// 3:44 PM CST). The University releases the booking and the person goes into the type's pipeline (Sales for a Discovery
// Call, the WNW pipeline for a WNW Discovery Call, Shane Dec 17) at a new first stage, "Booking started, not confirmed", with a tag and a note for the caller. No call task (Shane, Dec 10).
//
//   switch    org_settings 'hub_lapsed_bookings' = { "types": { "<appointment type id>": { "pipeline", "stage" } },
//             "start_at": "<ISO>" }. With no setting nothing runs and the booking sync behaves as before.
//   lapsed    a booking of a listed type, status released, whose booking lead was never verified, made at or after
//             start_at. The catch-up is the same rule with an earlier start_at, so it is a data change with its own go.
//   skips     test and staff addresses; anyone with a discovery booking that is confirmed, arrived or no_show, or was
//             ever verified (before or after); a booking already handled (its booking_lapsed timeline entry)
//   writes    the Hub contact (found by email, then phone, or created, with the opt_out_default email grant), the tag,
//             one note, the card (forward only: a later stage stays), its deal row and the timeline entry
// University tables are read only. Logs and job_runs carry ids, counts and codes, never names, addresses or answers.
import type { SupabaseClient } from '@supabase/supabase-js'
import { recordOptOutDefaultEmail } from '@/lib/marketing/opt-out-default'
import { isUsableEmail } from '@/lib/contacts/match'
import { loadPipelines, placeContact } from '@/lib/pipelines/positions'
import { loadTestFilter } from '@/lib/metrics/test-filter'
import { answerList, routeStage } from './placement'
import { findContact } from './sync'

export const LAPSED_SETTING = 'hub_lapsed_bookings'
export const LAPSED_TAG = 'Booking started, not confirmed'
export const LAPSED_EVENT = 'booking_lapsed'
export const LAPSED_SOURCE = 'automation:lapsed_booking'
/** The University's hold is one hour; after this an unverified, unreleased booking is not a guest hold. */
export const HOLD_MINUTES = 120
/** Production ids, the types a dry run reads before any setting exists. */
export const DISCOVERY_PIPELINES: Record<string, string> = {
  'e93799e2-4340-494c-881a-94b8792d0ee5': 'default', // Discovery Call: the Sales Pipeline
  'eeeb4aac-4991-4785-a505-0c40a930c366': 'pipeline-1790143608575', // WNW Discovery Call: the WNW pipeline (Dec 7 routing; Shane, Dec 17)
}
export const DISCOVERY_TYPES = Object.keys(DISCOVERY_PIPELINES)
const HAD_A_CALL = ['confirmed', 'arrived', 'no_show']
const MAX_READ = 200

export interface LapsedTarget { pipeline: string; stage: string }
export interface LapsedConfig { types: Map<string, LapsedTarget>; startAt: string }

/** Pure: the setting, or null (off) when it has no usable type or no start_at. */
export function parseLapsedConfig(raw: unknown): LapsedConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, any>
  if (typeof r.start_at !== 'string' || Number.isNaN(Date.parse(r.start_at))) return null
  const types = new Map<string, LapsedTarget>()
  for (const [id, v] of Object.entries((r.types ?? {}) as Record<string, any>)) {
    if (typeof v?.pipeline === 'string' && v.pipeline && typeof v?.stage === 'string' && v.stage) types.set(id.toLowerCase(), { pipeline: v.pipeline, stage: v.stage })
  }
  return types.size ? { types, startAt: new Date(r.start_at).toISOString() } : null
}

export async function loadLapsedConfigs(db: SupabaseClient): Promise<Map<string, LapsedConfig>> {
  const { data, error } = await db.from('org_settings').select('org_id, setting_value').eq('setting_key', LAPSED_SETTING)
  if (error) throw new Error(`lapsed setting ${error.code ?? 'unknown'}`)
  const out = new Map<string, LapsedConfig>()
  for (const r of (data ?? []) as any[]) { const c = parseLapsedConfig(r.setting_value); if (c) out.set(r.org_id, c) }
  return out
}

/** Pure: an unverified booking still inside the guest hold, which the booking sync must not place yet. */
export function onHold(lead: { verified_at?: string | null; created_at?: string | null } | null | undefined, nowMs: number): boolean {
  if (!lead || lead.verified_at) return false
  const made = Date.parse(String(lead.created_at ?? ''))
  return Number.isFinite(made) && nowMs - made < HOLD_MINUTES * 60_000
}

export interface LapsedCounts { released: number; lapsed: number; placed: number; kept: number; skipped_done: number; skipped_booked: number; skipped_test: number; skipped_staff: number; no_email: number; failed: number }
export interface LapsedRow { bookingId: string; name: string; type: string; startsAt: string; triedAt: string; currentStage: string | null }

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&')
const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '')
const when = (iso: string) => `${new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))} ET`

async function read(q: PromiseLike<{ data: any; error: any }>, what: string): Promise<any[]> {
  const { data, error } = await q
  if (error) throw new Error(`${what} ${error.code ?? 'unknown'}`)
  return (data ?? []) as any[]
}

/** Whether this address has a discovery call that was ever a real booking. */
async function hasRealBooking(db: SupabaseClient, orgId: string, email: string, typeIds: string[]): Promise<boolean> {
  const leads = await read(db.from('nr_booking_leads').select('id, verified_at').eq('org_id', orgId).ilike('email', escapeLike(email)), 'leads')
  if (leads.some((l) => l.verified_at)) return true
  const profiles = await read(db.from('profiles').select('id').ilike('email', escapeLike(email)), 'profiles')
  const theirs = async (col: string, ids: string[]) => ids.length
    ? read(db.from('nr_bookings').select('id').in(col, ids).in('appointment_type_id', typeIds).in('status', HAD_A_CALL).limit(1), 'other bookings')
    : []
  return (await theirs('lead_id', leads.map((l) => l.id))).length > 0 || (await theirs('participant_id', profiles.map((p) => p.id))).length > 0
}

/**
 * One org's lapsed bookings since config.startAt. dry: reads only and lists who would be placed.
 */
async function runOrg(db: SupabaseClient, orgId: string, config: LapsedConfig, dry: boolean, deadline: number, counts: LapsedCounts, list: LapsedRow[]) {
  const typeIds = Array.from(config.types.keys())
  const bookings = await read(db.from('nr_bookings').select('id, org_id, appointment_type_id, lead_id, starts_at, created_at, intake_answers')
    .eq('org_id', orgId).eq('status', 'released').in('appointment_type_id', typeIds).gte('created_at', config.startAt)
    .order('created_at', { ascending: true }).limit(MAX_READ), 'released bookings')
  counts.released += bookings.length
  if (!bookings.length) return

  const done = new Set((await read(db.from('contact_timeline').select('source_id').eq('org_id', orgId).eq('event_type', LAPSED_EVENT)
    .in('source_id', bookings.map((b) => b.id)), 'handled')).map((r) => String(r.source_id)))
  const todo = bookings.filter((b) => !done.has(b.id))
  counts.skipped_done += bookings.length - todo.length
  if (!todo.length) return

  const leads = new Map((await read(db.from('nr_booking_leads').select('id, name, email, phone, topic, verified_at').in('id', todo.map((b) => b.lead_id).filter(Boolean)), 'leads')).map((l) => [l.id, l]))
  const types = new Map((await read(db.from('nr_appointment_types').select('id, name, intake_questions').in('id', typeIds), 'types')).map((t) => [t.id, t]))
  const staff = new Set((await read(db.from('team_profiles').select('email').eq('org_id', orgId).eq('status', 'active'), 'staff')).map((r) => lower(r.email)))
  const filter = await loadTestFilter(db)
  const pipelines = await loadPipelines(db, orgId)
  const seen = new Set<string>()

  for (const b of todo) {
    if (Date.now() > deadline) return
    const lead = leads.get(b.lead_id)
    if (!lead || lead.verified_at) continue
    const email = lower(lead.email)
    if (!email || !isUsableEmail(email)) { counts.no_email++; continue }
    if (filter.isTestEmail(email)) { counts.skipped_test++; continue }
    if (staff.has(email)) { counts.skipped_staff++; continue }
    try {
      if (await hasRealBooking(db, orgId, email, typeIds)) { counts.skipped_booked++; continue }
      let contact = await findContact(db, orgId, email, lead.phone)
      if (contact) {
        const { data: c } = await db.from('contacts').select('id, email, phone, tags').eq('id', contact.id).maybeSingle()
        if (c && filter.isTestContact(c as any)) { counts.skipped_test++; continue }
      }
      counts.lapsed++
      const type = types.get(b.appointment_type_id)
      const typeName = type?.name ?? 'Discovery call'
      const target = routeStage(pipelines.map((p) => ({ id: p.id, key: p.key, name: p.name, stages: p.stages })), { pipeline_id: config.types.get(b.appointment_type_id)!.pipeline, stage_name: config.types.get(b.appointment_type_id)!.stage })
      if (dry) {
        let current: string | null = null
        if (contact && target.ok) {
          const { data: pos } = await db.from('contact_pipeline_positions').select('stage_id').eq('contact_id', contact.id).eq('pipeline_id', target.pipeline.id).maybeSingle()
          current = target.pipeline.stages.find((s) => s.id === (pos as any)?.stage_id)?.name ?? null
        }
        if (!seen.has(email)) list.push({ bookingId: b.id, name: String(lead.name ?? ''), type: typeName, startsAt: b.starts_at, triedAt: b.created_at, currentStage: current })
        seen.add(email)
        continue
      }
      // the stage is added by its own go: until it exists nothing is written for this booking
      if (!target.ok) { counts.failed++; console.warn(`[lapsed] booking=${b.id} ${target.reason}`); continue }

      if (!contact) {
        const parts = String(lead.name ?? '').trim().split(/\s+/).filter(Boolean)
        const { data, error } = await db.from('contacts').insert({
          org_id: orgId, first_name: parts[0] || 'Guest', last_name: parts.slice(1).join(' '), email, phone: lead.phone || null, source: 'university_booking',
        }).select('id, org_id, merged_into_id').single()
        if (error || !data) throw new Error(`create ${error?.code ?? 'unknown'}`)
        contact = data as any
        await recordOptOutDefaultEmail(db, contact!.id, 'university_booking')
      }
      const contactId = contact!.id as string

      const { data: cur, error: cErr } = await db.from('contacts').select('tags').eq('id', contactId).maybeSingle()
      if (cErr) throw new Error(`tags read ${cErr.code ?? 'unknown'}`)
      const tags: string[] = (cur as any)?.tags ?? []
      if (!tags.includes(LAPSED_TAG)) {
        const { error } = await db.from('contacts').update({ tags: [...tags, LAPSED_TAG], updated_at: new Date().toISOString() }).eq('id', contactId)
        if (error) throw new Error(`tag ${error.code ?? 'unknown'}`)
      }

      const answers = answerList(type?.intake_questions, b.intake_answers).filter((a) => a.answer.trim()).map((a) => `${a.label}: ${a.answer.trim()}`)
      if (String(lead.topic ?? '').trim()) answers.unshift(`Topic: ${String(lead.topic).trim()}`)
      const body = [
        `${LAPSED_TAG}: ${typeName}.`,
        `Time picked: ${when(b.starts_at)}. Tried on ${when(b.created_at)}. The email was never confirmed, so the time was released.`,
        answers.length ? `Their answers:\n${answers.join('\n')}` : 'No intake answers.',
      ].join('\n')
      const { error: nErr } = await db.from('contact_notes').insert({ org_id: orgId, contact_id: contactId, author_id: null, type: 'system', pinned: false, body })
      if (nErr) throw new Error(`note ${nErr.code ?? 'unknown'}`)

      const r = await placeContact(db, contactId, target.stage.id, true, LAPSED_SOURCE)
      if (r.placed) {
        counts.placed++
        if (!r.moved) {
          const now = new Date().toISOString()
          const { error } = await db.from('hub_pipeline_deals').upsert({ org_id: orgId, contact_id: contactId, pipeline_key: target.pipeline.key, stage_changed_at: now, entered_at: now, won_at: null, lost_at: null, updated_at: now }, { onConflict: 'contact_id,pipeline_key' })
          if (error) console.error(`[lapsed] deal row failed: ${error.code ?? 'unknown'}`)
        }
      } else counts.kept++

      // last: the marker that makes a re-run do nothing
      const { error: tErr } = await db.from('contact_timeline').insert({
        org_id: orgId, contact_id: contactId, event_type: LAPSED_EVENT, title: `${LAPSED_TAG}: ${typeName}`,
        description: `${when(b.starts_at)}. ${r.placed ? `Added at ${target.stage.name}.` : 'Sales stage kept.'}`,
        metadata: { booking_id: b.id, appointment_type_id: b.appointment_type_id, starts_at: b.starts_at, placed: r.placed },
        source_table: 'nr_bookings', source_id: b.id, actor_type: 'system', occurred_at: new Date().toISOString(),
      })
      if (tErr) throw new Error(`timeline ${tErr.code ?? 'unknown'}`)
    } catch (e: any) {
      counts.failed++
      console.error(`[lapsed] booking ${b.id} failed: ${String(e?.message ?? 'error').slice(0, 60)}`)
    }
  }
}

const zero = (): LapsedCounts => ({ released: 0, lapsed: 0, placed: 0, kept: 0, skipped_done: 0, skipped_booked: 0, skipped_test: 0, skipped_staff: 0, no_email: 0, failed: 0 })

/** The live run: every org with the setting. */
export async function runLapsedBookings(db: SupabaseClient, deadline: number): Promise<LapsedCounts> {
  const counts = zero()
  for (const [orgId, config] of Array.from((await loadLapsedConfigs(db)).entries())) await runOrg(db, orgId, config, false, deadline, counts, [])
  return counts
}

/** The catch-up dry run: who a start_at of `since` would place. Reads only; works before the setting or the stage exist. */
export async function dryLapsedBookings(db: SupabaseClient, since: string): Promise<{ counts: LapsedCounts; people: LapsedRow[] }> {
  const counts = zero(); const people: LapsedRow[] = []
  const orgs = await read(db.from('nr_appointment_types').select('id, org_id').in('id', DISCOVERY_TYPES), 'types')
  for (const orgId of Array.from(new Set(orgs.map((t) => String(t.org_id))))) {
    const types = new Map(orgs.filter((t) => t.org_id === orgId).map((t) => [String(t.id), { pipeline: DISCOVERY_PIPELINES[String(t.id)] ?? 'default', stage: LAPSED_TAG }]))
    await runOrg(db, orgId, { types, startAt: new Date(since).toISOString() }, true, Date.now() + 45_000, counts, people)
  }
  return { counts, people }
}
