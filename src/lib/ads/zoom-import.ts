// src/lib/ads/zoom-import.ts
// Choose Your Year Dec 15, the two Zoom imports. Both are staff buttons on /ads/import: a preview that writes nothing,
// then a write after a click. Both are safe to run twice: the second run of the same input writes nothing.
//
//   REGISTRANT SYNC   people who registered on Zoom directly become Hub contacts, and every registrant's id and join
//                     link land on their contact_attribution row (filled only where null; first touch is untouched).
//   PARTICIPANT IMPORT after the meeting: who attended, who stayed to the end, who is giveaway eligible, from the
//                     Zoom participant report (API) or the participant CSV. Forward only: minutes never go down,
//                     stayed_to_end is never unset, a tag is never removed, a card never moves back.
//
// EVERY DECISION IS A PURE FUNCTION (planRegistrant, readParticipantCsv, parseZoomTime, matchParticipant, reportEnd,
// groupParticipants, planAttendee, ...) so scripts/ads/ingest-tamper.cjs tests them with no database.
//
// NEVER SENDS, NEVER ENROLLS, NEVER RECORDS CONSENT: the same limits as the Klaviyo import (klaviyo-import.ts). This
// file writes only contacts, contact_attribution and ad_events (ZOOM_WRITE_TABLES), calls only hub_pipeline_place
// (ZOOM_WRITE_RPCS), and refuses to write while an active campaign route listens on any tag or stage it can write
// (listeningRoutes). A Zoom registration carries no marketing or SMS consent, so record_consent is never called.
// CALL TASKS: after a registrant sync write the route adds the missing call tasks (src/lib/ads/call-tasks.ts),
// public.tasks only.
// SALES NEW LEAD (inbox 025, Shane's ruling relayed Dec 10 4:52 PM ET): the attendance write places each QUALIFIED
// attendee (isQualifiedLead, staff and test addresses left out) in the Sales Pipeline (legacy key default) at New Lead,
// forward only (hub_pipeline_place, only_forward true, source cyy_dec15:qualified), with the marker tag
// QUALIFIED_MARKER_TAG. Anyone already in Sales (New Lead or further) is left where they are. No call task is created
// by this step. A route listening on the New Lead stage or the marker tag holds this step only (salesHeldBy).
//
// Logs carry counts and codes only: never a name, an email or a registrant id.
import { activeSettingsKey, activeCampaignTag, scopedExternalId, campaignMeta } from '@/lib/campaigns/active'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  TAGS, SETTINGS_KEY, attendance, giveawayEligible, hookTags, isQualifiedLead, type HubCyySettings, type PipelineStageName,
} from '@/lib/ads/contract'
import {
  buildIndex, matchRow, liveContacts, existingClientEmails, createContact, addMissingTags, listeningRoutes, parseCsv,
  normHeader, isoOrNull, chunks, type ContactSnap,
} from '@/lib/ads/klaviyo-import'
import { cyyPipeline, forwardMove, moveForward } from '@/lib/pipelines/live-show'
import { loadPipelines, placeContact, removeFromPipeline, type PipelineRef } from '@/lib/pipelines/positions'
import type { ZoomRegistrantRow, ZoomParticipantRow } from '@/lib/ads/zoom'
import { registrationRecord, signupTags, stampRun, planFill, fillUpdate, FILLED_BY_LIVE, type RunStamp, type ExistingLead, type LeadFill, readTestEmails, isStaffTest } from '@/lib/ads/registrations'
import { confirmsOf, giveawayExclusion, readExcludedEmails, splitNotetakers, SALES_NEW_LEAD as NEW_LEAD, SALES_MARKER, type ExclusionRule, type Registrant, type UndoPlan } from '@/lib/ads/zoom-match'
import { routeStage } from '@/lib/bookings/placement'

/** Tables these imports write, and RPCs they call. Nothing else. */
export const ZOOM_WRITE_TABLES = ['contacts', 'contact_attribution', 'ad_events'] as const
export const ZOOM_WRITE_RPCS = ['hub_pipeline_place', 'hub_pipeline_remove'] as const

/** The Sales Pipeline's legacy key and first stage: where a qualified attendee is placed (inbox 025). */
export const SALES_PIPELINE_KEY = 'default'
export const SALES_NEW_LEAD = NEW_LEAD
/** The stage before New Lead (lib/bookings/lapsed.ts): a card there is still moved forward to New Lead. */
const LAPSED_STAGE = 'Booking started, not confirmed'
/** contact_pipeline_positions.source of that placement. */
export const SALES_SOURCE = 'cyy_dec15:qualified'
/** The tag written with that placement, saying why the person is in Sales. Removed only by the Undo of the confirm that placed them. */
export const QUALIFIED_MARKER_TAG = SALES_MARKER

/** contacts.source for a contact the registrant sync creates: starts with 'import', so metrics never count it as a new arrival. */
export const ZOOM_CONTACT_SOURCE = 'import_zoom_cyy'
/** contact_attribution.source and the lead event's source for a Zoom-direct registrant. */
export const ZOOM_DIRECT_SOURCE = 'zoom_direct'
/** The attended event's source. */
export const PARTICIPANT_SOURCE = 'zoom_participants'
/** The only stages each import can write, so the only stage routes that can block it. */
export const REGISTRANT_STAGES: readonly PipelineStageName[] = ['Registered']
export const ATTENDANCE_STAGES: readonly PipelineStageName[] = ['Attended', 'Stayed to End']

const fail = (what: string, e: { code?: string } | null) => new Error(`${what} read: ${e?.code ?? 'unknown'}`)
const bump = (o: Record<string, number>, k: string) => { o[k] = (o[k] ?? 0) + 1 }

// ─── Shared reads ────────────────────────────────────────────────────────────────────────────────────────────────

/** hub_cyy, read at run time (the rehearsal points it at a test meeting). Null when absent or without a meeting id. */
export async function loadCyySettings(db: SupabaseClient, orgId: string): Promise<HubCyySettings | null> {
  const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', activeSettingsKey()).maybeSingle()
  if (error) throw fail('org_settings', error)
  const v = (data as any)?.setting_value
  if (!v || typeof v !== 'object' || !String(v.meeting_id ?? '').trim()) return null
  return { ...v, meeting_id: String(v.meeting_id).trim() } as HubCyySettings
}

async function activeRouteKeys(db: SupabaseClient, orgId: string): Promise<string[]> {
  const { data, error } = await db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true)
  if (error) throw fail('campaign_routes', error)
  return ((data ?? []) as any[]).map((r) => String(r.source_key))
}

async function cardsFor(db: SupabaseClient, pipeline: PipelineRef, ids: string[]): Promise<Map<string, string>> {
  const cards = new Map<string, string>()
  for (const ch of chunks(ids, 200)) {
    const { data, error } = await db.from('contact_pipeline_positions').select('contact_id, stage_id').eq('pipeline_id', pipeline.id).in('contact_id', ch)
    if (error) throw fail('positions', error)
    ;((data ?? []) as any[]).forEach((r) => cards.set(r.contact_id, pipeline.stages.find((s) => s.id === r.stage_id)?.name ?? '?'))
  }
  return cards
}

// ═══ REGISTRANT SYNC ═════════════════════════════════════════════════════════════════════════════════════════════

export interface RegistrantFacts {
  contact: ContactSnap | null
  /** the contact's attribution row, or null when it has none */
  attribution: { zoom_registrant_id: string | null; zoom_join_url: string | null } | null
  /** stage name of the contact's card in Choose Your Year Dec 15, or null */
  card: string | null
  enrolled: boolean
  /** a registration record for this registrant (zoom:<registrant id>) is already in the org */
  leadRecorded: boolean
  /** that record, when leadRecorded (its id and metadata, for the fill-in) */
  leadExisting?: ExistingLead | null
}

export interface RegistrantPlan {
  index: number
  registrantId: string
  match: 'new' | 'matched'
  contactId: string | null
  create: Record<string, unknown> | null
  attribution: Record<string, unknown> | null
  /** null fields to fill on an existing attribution row */
  fill: { zoom_registrant_id?: string; zoom_join_url?: string } | null
  tagsToAdd: string[]
  tagsWritten: string[]
  existingClient: boolean
  leadEvent: Record<string, unknown> | null
  /** the record already there lacks a hook: the keys to add to it (registrations.ts planFill), or null */
  leadFill: LeadFill | null
  place: boolean
}

/** Pure: everything one registrant writes, given what is already there. */
export function planRegistrant(r: ZoomRegistrantRow, index: number, orgId: string, f: RegistrantFacts, meetingId: string, nowIso: string): RegistrantPlan {
  const at = isoOrNull(r.create_time) ?? nowIso
  // a Zoom-direct registration is organic: hook:organic as a first touch only; a contact with a first touch gets no
  // hook:organic (signupTags), so a Klaviyo registrant also on the Zoom list keeps only their own hook
  const first = signupTags(hookTags('organic'), {}, !!f.attribution)
  const want = Array.from(new Set([activeCampaignTag() ?? TAGS.campaign, ...first, ...(f.enrolled ? [TAGS.existingClient] : [])]))
  const have = f.contact?.tags ?? []
  const tagsToAdd = f.contact ? want.filter((t) => !have.includes(t)) : []
  const create = f.contact ? null : {
    org_id: orgId, first_name: r.first_name || 'Unknown', last_name: r.last_name || '', email: r.email, phone: null,
    source: ZOOM_CONTACT_SOURCE, acquisition_source: ZOOM_DIRECT_SOURCE, tags: want,
  }
  const attribution = f.attribution ? null : {
    org_id: orgId, source: ZOOM_DIRECT_SOURCE, platform: null, qualifiers: {}, first_touch_at: at,
    zoom_registrant_id: r.id, zoom_join_url: r.join_url ?? null, landed_via: 'zoom_registration',
  }
  let fill: RegistrantPlan['fill'] = null
  if (f.attribution) {
    const x: NonNullable<RegistrantPlan['fill']> = {}
    if (!f.attribution.zoom_registrant_id && r.id) x.zoom_registrant_id = r.id
    if (!f.attribution.zoom_join_url && r.join_url) x.zoom_join_url = r.join_url
    fill = Object.keys(x).length ? x : null
  }
  // the registration record: one per registrant (zoom:<registrant id>), whatever touch came first
  const record = registrationRecord({
    orgId, source: ZOOM_DIRECT_SOURCE, externalId: scopedExternalId(`zoom:${r.id}`), at, hook: 'organic', utmContent: null, extra: { meeting_id: meetingId, ...campaignMeta() },
  })
  return {
    index, registrantId: r.id, match: f.contact ? 'matched' : 'new', contactId: f.contact?.id ?? null,
    create, attribution, fill, tagsToAdd, tagsWritten: f.contact ? tagsToAdd : want, existingClient: f.enrolled,
    leadEvent: f.leadRecorded ? null : record,
    leadFill: f.leadRecorded ? planFill(f.leadExisting, record) : null,
    place: forwardMove(f.card, 'Registered') !== null,
  }
}

export const registrantWritesNothing = (p: RegistrantPlan) => !p.create && !p.attribution && !p.fill && !p.tagsToAdd.length && !p.leadEvent && !p.leadFill && !p.place

export interface RegistrantSummary {
  registrantsRead: number
  alreadyInHub: number
  newContacts: number
  idsToFill: number
  attributionRows: number
  leadEvents: number
  /** records already there, written before PR 139, that get their hook filled in */
  leadsToFill: number
  cardsPlaced: number
  existingClients: number
  withoutEmail: number
  sameEmailTwice: number
  nothingToWrite: number
}

export function summariseRegistrants(read: number, noEmail: number, twice: number, plans: RegistrantPlan[]): RegistrantSummary {
  const s: RegistrantSummary = { registrantsRead: read, alreadyInHub: 0, newContacts: 0, idsToFill: 0, attributionRows: 0, leadEvents: 0, leadsToFill: 0,
    cardsPlaced: 0, existingClients: 0, withoutEmail: noEmail, sameEmailTwice: twice, nothingToWrite: 0 }
  for (const p of plans) {
    if (p.match === 'new') s.newContacts++; else s.alreadyInHub++
    if (p.fill) s.idsToFill++
    if (p.attribution) s.attributionRows++
    if (p.leadEvent) s.leadEvents++
    if (p.leadFill) s.leadsToFill++
    if (p.place) s.cardsPlaced++
    if (p.existingClient) s.existingClients++
    if (registrantWritesNothing(p)) s.nothingToWrite++
  }
  return s
}

export interface RegistrantSyncPlan {
  plans: RegistrantPlan[]
  registrants: ZoomRegistrantRow[]
  summary: RegistrantSummary
  /** registrants with no usable email: listed on the screen, never matched, never created */
  withoutEmail: Array<{ registrant_id: string; name: string }>
  blockedBy: string[]
  problem: string | null
  registeredStageId: string | null
}

/** Reads everything the plan needs and plans every registrant. Writes nothing. */
export async function planRegistrantSync(db: SupabaseClient, orgId: string, meetingId: string, registrants: ZoomRegistrantRow[],
  now = new Date()): Promise<RegistrantSyncPlan> {
  const base = { registrants, withoutEmail: [] as RegistrantSyncPlan['withoutEmail'], blockedBy: [] as string[], registeredStageId: null as string | null }
  const cyy = cyyPipeline(await loadPipelines(db, orgId))
  if (!cyy) return { ...base, plans: [], summary: summariseRegistrants(registrants.length, 0, 0, []), problem: 'pipeline_missing' }

  const usable: ZoomRegistrantRow[] = []
  const seen = new Set<string>()
  let twice = 0
  for (const r of registrants) {
    const email = String(r.email ?? '').trim().toLowerCase()
    if (!email || !email.includes('@')) { base.withoutEmail.push({ registrant_id: r.id, name: [r.first_name, r.last_name].filter(Boolean).join(' ') }); continue }
    if (seen.has(email)) { twice++; continue }
    seen.add(email)
    usable.push({ ...r, email })
  }

  const idx = buildIndex(await liveContacts(db, orgId))
  const matched = usable.map((r) => matchRow(idx, r.email, null))
  const ids = Array.from(new Set(matched.filter(Boolean).map((c) => c!.id)))
  const attr = new Map<string, { zoom_registrant_id: string | null; zoom_join_url: string | null }>()
  for (const ch of chunks(ids, 200)) {
    const a = await db.from('contact_attribution').select('contact_id, zoom_registrant_id, zoom_join_url').in('contact_id', ch)
    if (a.error) throw fail('contact_attribution', a.error)
    ;((a.data ?? []) as any[]).forEach((r) => attr.set(r.contact_id, { zoom_registrant_id: r.zoom_registrant_id ?? null, zoom_join_url: r.zoom_join_url ?? null }))
  }
  // registration records already in the org, by registrant id (one per registrant, whichever contact)
  const leads = new Map<string, ExistingLead>()
  for (const ch of chunks(usable.map((r) => scopedExternalId(`zoom:${r.id}`)), 200)) {
    const ev = await db.from('ad_events').select('id, external_id, metadata').eq('org_id', orgId).eq('event', 'lead').in('external_id', ch)
    if (ev.error) throw fail('ad_events', ev.error)
    ;((ev.data ?? []) as any[]).forEach((r) => { if (!leads.has(String(r.external_id ?? ''))) leads.set(String(r.external_id ?? ''), { id: r.id, metadata: r.metadata }) })
  }
  const cards = await cardsFor(db, cyy.pipeline, ids)
  const enrolled = await existingClientEmails(db)

  const nowIso = now.toISOString()
  const plans = usable.map((r, i) => {
    const c = matched[i]
    return planRegistrant(r, i, orgId, {
      contact: c, attribution: c ? attr.get(c.id) ?? null : null, card: c ? cards.get(c.id) ?? null : null,
      enrolled: enrolled.has(r.email), leadRecorded: leads.has(scopedExternalId(`zoom:${r.id}`)), leadExisting: leads.get(scopedExternalId(`zoom:${r.id}`)) ?? null,
    }, meetingId, nowIso)
  })
  const blockedBy = listeningRoutes(await activeRouteKeys(db, orgId), Array.from(new Set(plans.flatMap((p) => p.tagsWritten))),
    REGISTRANT_STAGES.map((n) => cyy.stages.get(n)!.id))
  return { ...base, plans, summary: summariseRegistrants(registrants.length, base.withoutEmail.length, twice, plans), blockedBy, problem: null,
    registeredStageId: cyy.stages.get('Registered')!.id }
}

export interface RegistrantWriteResult {
  contactsCreated: number; attributionRows: number; idsFilled: number; tagsAdded: number; leadEvents: number; leadsFilled: number; cardsPlaced: number
  alreadyRecorded: number; unchanged: number; createdIds: string[]; errors: Array<{ index: number; step: string; code: string }>
}

/** Writes the plan registrant by registrant. A failed step records the error and the rest continue. */
export async function writeRegistrantSync(db: SupabaseClient, plan: RegistrantSyncPlan, run: RunStamp | null = null): Promise<RegistrantWriteResult> {
  if (plan.problem || plan.blockedBy.length || !plan.registeredStageId) throw new Error('registrant sync is not allowed to write')
  const res: RegistrantWriteResult = { contactsCreated: 0, attributionRows: 0, idsFilled: 0, tagsAdded: 0, leadEvents: 0, leadsFilled: 0, cardsPlaced: 0,
    alreadyRecorded: 0, unchanged: 0, createdIds: [], errors: [] }
  for (const p of plan.plans) {
    if (registrantWritesNothing(p)) { res.unchanged++; continue }
    const err = (step: string, code: string | null | undefined) => res.errors.push({ index: p.index, step, code: code ?? 'unknown' })
    let contactId = p.contactId
    if (p.create) {
      const made = await createContact(db, p.create)
      if (!made.id) { err('contact', made.code); continue }
      contactId = made.id
      res.contactsCreated++
      res.createdIds.push(made.id)
      res.tagsAdded += p.tagsWritten.length
    }
    let firstTouch = true, wroteAttr = false, tagsWrote: string[] = p.create ? p.tagsWritten : []
    if (p.attribution) {
      const { error } = await db.from('contact_attribution').insert({ ...p.attribution, contact_id: contactId })
      if (error?.code === '23505') { firstTouch = false; res.alreadyRecorded++ }
      else if (error) { err('attribution', error.code); continue }
      else { res.attributionRows++; wroteAttr = true }
    }
    // fill each id only where it is still null; never overwrite, never touch another column
    const fill = p.fill ?? (!firstTouch ? { zoom_registrant_id: p.registrantId, ...(p.attribution?.zoom_join_url ? { zoom_join_url: String(p.attribution.zoom_join_url) } : {}) } : null)
    if (fill) {
      let n = 0
      for (const [col, val] of Object.entries(fill)) {
        const { error } = await db.from('contact_attribution').update({ [col]: val }).eq('contact_id', contactId!).is(col, null)
        if (error) err(`fill_${col}`, error.code); else n++
      }
      if (n) res.idsFilled++
    }
    if (!p.create && p.tagsToAdd.length) {
      const add = firstTouch ? p.tagsToAdd : p.tagsToAdd.filter((t) => t !== TAGS.hookOrganic)
      const t = await addMissingTags(db, contactId!, add)
      if (t.code) err('tags', t.code); else { res.tagsAdded += t.added; tagsWrote = add }
    }
    if (p.leadEvent) {
      const lead = stampRun(p.leadEvent, run, { contact: !!p.create, attribution: wroteAttr, tags: tagsWrote, card: p.place, consent: 0 })
      const { error } = await db.from('ad_events').insert({ ...lead, contact_id: contactId })
      if (error?.code === '23505') res.alreadyRecorded++
      else if (error) err('lead_event', error.code)
      else res.leadEvents++
    }
    if (p.leadFill) {
      const { error } = await db.from('ad_events').update(fillUpdate(p.leadFill, run?.id ?? FILLED_BY_LIVE)).eq('id', p.leadFill.id)
      if (error) err('lead_fill', error.code); else res.leadsFilled++
    }
    if (p.place) {
      try {
        const r = await placeContact(db, contactId!, plan.registeredStageId, true, 'zoom_registrant_sync')
        if (r.placed) res.cardsPlaced++
      } catch (e) { err('pipeline', (e as Error).message.replace(/^place: /, '')) }
    }
  }
  return res
}

// ═══ PARTICIPANT IMPORT ══════════════════════════════════════════════════════════════════════════════════════════

/** One join, from the API or a CSV line. Times are ISO 8601. */
export interface PRow { line: number; name: string | null; email: string | null; registrant_id: string | null; join_time: string; leave_time: string | null }

export type PField = 'name' | 'email' | 'join_time' | 'leave_time' | 'registrant_id'
/** THE participant CSV header mapping (Zoom's "Meeting participants" export). Case, spaces and underscores ignored. ASSUMED. */
export const PARTICIPANT_HEADER_ALIASES: Record<PField, readonly string[]> = {
  name: ['name (original name)', 'name', 'participant', 'participant name', 'display name', 'user name'],
  email: ['user email', 'email', 'email address', 'participant email', 'user_email'],
  join_time: ['join time', 'join_time', 'joined', 'join'],
  leave_time: ['leave time', 'leave_time', 'left', 'leave'],
  registrant_id: ['registrant id', 'registrant_id', 'registrantid'],
}

/**
 * Pure: a Zoom time as ISO 8601. A time with Z or an offset is taken as is. A time without one (Zoom's CSV writes
 * "12/15/2026 11:58:03 AM" in the account's time zone) is read in `offset`, the offset of hub_cyy.start_at.
 */
export function parseZoomTime(v: string | null | undefined, offset: string): string | null {
  const s = String(v ?? '').trim()
  if (!s) return null
  if (/(Z|[+-]\d\d:?\d\d)$/i.test(s)) { const t = Date.parse(s); return Number.isFinite(t) ? new Date(t).toISOString() : null }
  const pad = (n: string | number) => String(n).padStart(2, '0')
  let y: string, mo: string, d: string, h: number, mi: string, se: string
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i.exec(s)
  const iso = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s)
  if (us) {
    ;[mo, d, y] = [us[1], us[2], us[3]]; h = Number(us[4]); mi = us[5]; se = us[6] ?? '00'
    const ap = (us[7] ?? '').toUpperCase()
    if (ap === 'PM' && h < 12) h += 12
    if (ap === 'AM' && h === 12) h = 0
  } else if (iso) {
    ;[y, mo, d] = [iso[1], iso[2], iso[3]]; h = Number(iso[4]); mi = iso[5]; se = iso[6] ?? '00'
  } else return null
  const t = Date.parse(`${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${mi}:${se}${offset}`)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

/** Pure: the offset of an ISO time ("-05:00"), or "-05:00" (Eastern standard time, Dec 15) when it has none. */
export function offsetOf(isoWithOffset: string | null | undefined): string {
  const m = /([+-]\d\d:\d\d)$/.exec(String(isoWithOffset ?? '').trim())
  return m ? m[1] : /Z$/i.test(String(isoWithOffset ?? '').trim()) ? '+00:00' : '-05:00'
}

export interface ParticipantCsv {
  rows: PRow[]
  skipped: Array<{ line: number; reason: 'no_join_time' }>
  headers: { unrecognised: string[]; missingRequired: PField[]; headerLine: number | null }
}

/**
 * Pure: the participant CSV. Zoom puts a meeting summary above the participant table, so the header row is the first
 * of the first 20 rows that holds a join time column. Line numbers are the file's.
 */
export function readParticipantCsv(text: string, offset: string): ParticipantCsv {
  const grid = parseCsv(text)
  const lookup = new Map<string, PField>()
  ;(Object.keys(PARTICIPANT_HEADER_ALIASES) as PField[]).forEach((f) => PARTICIPANT_HEADER_ALIASES[f].forEach((a) => lookup.set(normHeader(a), f)))
  let at = -1
  for (let k = 0; k < Math.min(grid.length, 20); k++) if (grid[k].some((h) => lookup.get(normHeader(h)) === 'join_time')) { at = k; break }
  const out: ParticipantCsv = { rows: [], skipped: [], headers: { unrecognised: [], missingRequired: [], headerLine: at === -1 ? null : at + 1 } }
  if (at === -1) { out.headers.missingRequired = ['join_time']; return out }
  const index: Partial<Record<PField, number>> = {}
  grid[at].forEach((h, i) => {
    const f = lookup.get(normHeader(h))
    if (f && index[f] === undefined) index[f] = i
    else if (String(h ?? '').trim()) out.headers.unrecognised.push(String(h).trim())
  })
  if (index.email === undefined && index.name === undefined && index.registrant_id === undefined) out.headers.missingRequired.push('email')
  const cell = (r: string[], f: PField) => { const i = index[f]; const v = i === undefined ? '' : String(r[i] ?? '').trim(); return v || null }
  for (let k = at + 1; k < grid.length; k++) {
    const r = grid[k], line = k + 1
    const join = parseZoomTime(cell(r, 'join_time'), offset)
    if (!join) { out.skipped.push({ line, reason: 'no_join_time' }); continue }
    out.rows.push({ line, name: cell(r, 'name'), email: cell(r, 'email')?.toLowerCase() ?? null, registrant_id: cell(r, 'registrant_id'),
      join_time: join, leave_time: parseZoomTime(cell(r, 'leave_time'), offset) })
  }
  return out
}

/** Pure: the API's rows as PRow (line = position in the report, from 1). */
export function fromApi(rows: ZoomParticipantRow[]): PRow[] {
  return rows.map((r, i) => ({ line: i + 1, name: r.name, email: r.user_email, registrant_id: r.registrant_id,
    join_time: isoOrNull(r.join_time) ?? '', leave_time: isoOrNull(r.leave_time) })).filter((r) => r.join_time)
}

/**
 * Pure: the report's end: the latest leave_time in the report. Open rows (no leave_time) are closed there, NEVER at
 * the time of the import. A report with no leave_time at all ends at its latest join (and the screen warns).
 */
export function reportEnd(rows: PRow[]): { end: string | null; noLeaveTimes: boolean } {
  let best = -Infinity
  for (const r of rows) { const t = r.leave_time ? Date.parse(r.leave_time) : NaN; if (Number.isFinite(t) && t > best) best = t }
  if (best !== -Infinity) return { end: new Date(best).toISOString(), noLeaveTimes: false }
  for (const r of rows) { const t = Date.parse(r.join_time); if (Number.isFinite(t) && t > best) best = t }
  return { end: best === -Infinity ? null : new Date(best).toISOString(), noLeaveTimes: true }
}

export const normName = (s: string | null | undefined) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()

export interface ParticipantIndex {
  people: Map<string, ContactSnap>
  /** contact_attribution.zoom_registrant_id -> contact id */
  byRegistrant: Map<string, string>
  /** normalised full name -> ids of the contacts REGISTERED FOR THIS CAMPAIGN (campaign tag) with that name */
  byName: Map<string, string[]>
  /** participant key -> contact id, the pairs a staff person confirmed (attended rows' metadata.confirms); optional */
  byConfirmed?: Map<string, string>
}

/** Pure: the name index, from the campaign's registered contacts only. */
export function nameIndex(contacts: ContactSnap[]): Map<string, string[]> {
  const m = new Map<string, string[]>()
  for (const c of contacts) {
    if (!(c.tags ?? []).includes(activeCampaignTag() ?? TAGS.campaign)) continue
    const n = normName(`${c.first_name ?? ''} ${c.last_name ?? ''}`)
    if (!n) continue
    m.set(n, [...(m.get(n) ?? []), c.id])
  }
  return m
}

export type MatchedBy = 'email' | 'registrant' | 'name' | 'confirmed'

/** Pure: the key of a participant who is not matched: its email, else its registrant id, else its normalised name. */
export const participantKey = (r: Pick<PRow, 'email' | 'registrant_id' | 'name' | 'line'>) =>
  r.email ? `e:${r.email}` : r.registrant_id ? `r:${r.registrant_id}` : `n:${normName(r.name) || `line${r.line}`}`

/**
 * Pure: who a participant row is, in this order: its email (the same-person rule); else its registrant id against
 * contact_attribution.zoom_registrant_id; else its display name when EXACTLY ONE registered contact of this campaign
 * has that full name (case and spacing ignored). Zoom's "Name (Original Name)" column may hold "Shown (Original)":
 * the whole value is tried first, then the part outside the brackets, then the part inside, each exact. Anything else
 * is unmatched: never guessed, never a new contact.
 */
export function matchParticipant(r: Pick<PRow, 'email' | 'registrant_id' | 'name'> & { line?: number }, ix: ParticipantIndex): { contactId: string | null; by: MatchedBy | null } {
  if (r.email) { const c = matchRow(ix.people, r.email, null); if (c) return { contactId: c.id, by: 'email' } }
  if (r.registrant_id) { const id = ix.byRegistrant.get(r.registrant_id); if (id) return { contactId: id, by: 'registrant' } }
  const full = normName(r.name)
  if (full) {
    const m = /^(.*?)\s*\((.*)\)$/.exec(full)
    const tries = Array.from(new Set([full, ...(m ? [normName(m[1]), normName(m[2])] : [])])).filter(Boolean)
    for (const n of tries) { const ids = ix.byName.get(n); if (ids && ids.length === 1) return { contactId: ids[0], by: 'name' } }
  }
  // a pair a staff person confirmed on the attendance screen (never automatic: see zoom-match.ts)
  const confirmed = ix.byConfirmed?.get(participantKey({ line: 0, ...r }))
  if (confirmed) return { contactId: confirmed, by: 'confirmed' }
  return { contactId: null, by: null }
}

export interface Person {
  contactId: string
  matchedBy: MatchedBy
  rows: PRow[]
}
export interface Unmatched { key: string; name: string | null; email: string | null; registrant_id: string | null; lines: number[]; minutes: number }

/** Pure: rows grouped per matched contact (all of a person's joins together) and per unmatched identity. */
export function groupParticipants(rows: PRow[], ix: ParticipantIndex, end: string): { people: Person[]; unmatched: Unmatched[] } {
  const rank: Record<MatchedBy, number> = { email: 0, registrant: 1, name: 2, confirmed: 3 }
  const people = new Map<string, Person>()
  const un = new Map<string, Unmatched & { rs: PRow[] }>()
  for (const r of rows) {
    const m = matchParticipant(r, ix)
    if (m.contactId && m.by) {
      const p = people.get(m.contactId) ?? { contactId: m.contactId, matchedBy: m.by, rows: [] }
      if (rank[m.by] < rank[p.matchedBy]) p.matchedBy = m.by
      p.rows.push(r)
      people.set(m.contactId, p)
    } else {
      const key = participantKey(r)
      const u = un.get(key) ?? { key, name: r.name, email: r.email, registrant_id: r.registrant_id, lines: [], minutes: 0, rs: [] }
      u.lines.push(r.line); u.rs.push(r)
      un.set(key, u)
    }
  }
  const unmatched = Array.from(un.values()).map(({ rs, ...u }) => ({ ...u, minutes: Math.round(attendance(asJoins(rs), end, end).minutes * 10) / 10 }))
  return { people: Array.from(people.values()), unmatched }
}

const asJoins = (rs: PRow[]) => rs.map((r) => ({ email: r.email ?? '', name: r.name, join_time: r.join_time, leave_time: r.leave_time }))

export interface AttendeeFacts {
  /** the stored attended row for this meeting, or null */
  stored: { id: string; metadata: Record<string, unknown> } | null
  tags: string[]
  card: string | null
  /** contact_attribution.q2 (for isQualifiedLead) */
  q2?: string | null
  /** a staff or test address (isStaffTest with hub_cyy.test_emails) */
  staffTest?: boolean
  /** stage name of the contact's card in the Sales Pipeline, or null when they have none there */
  salesCard?: string | null
}

/**
 * Pure: whether this attendee is placed in Sales at New Lead: a qualified lead (attended AND Q2 ready now or in the next
 * few months), not a staff or test address, with no Sales card yet or one still before New Lead (a lapsed booking); a
 * card at New Lead or further stays where it is.
 */
export function salesPlacement(attended: boolean, f: Pick<AttendeeFacts, 'q2' | 'staffTest' | 'salesCard'>): boolean {
  return isQualifiedLead(attended, f.q2) && !f.staffTest && (f.salesCard == null || f.salesCard === LAPSED_STAGE)
}

/** Pure: the active routes that listen on what the Sales step writes (the New Lead stage, the marker tag). */
export function salesGuard(routeKeys: string[], newLeadStageId: string): string[] {
  return listeningRoutes(routeKeys, [QUALIFIED_MARKER_TAG], [newLeadStageId])
}

export interface AttendeePlan {
  contactId: string
  matchedBy: MatchedBy
  minutes: number
  attended: boolean
  stayedToEnd: boolean
  eligible: boolean
  insert: Record<string, unknown> | null
  /** the stored row's id and its new metadata, only when this report moves it forward */
  upgrade: { id: string; metadata: Record<string, unknown> } | null
  tagsToAdd: string[]
  /** stages to move to, in order (forward only) */
  moves: PipelineStageName[]
  /** the card's stage when planned (null: no card in the pipeline) */
  cardBefore: string | null
  /** place in the Sales Pipeline at New Lead, with the marker tag (inbox 025) */
  sales: boolean
}

/**
 * Pure: what one person's joins write. Nothing for someone who did not attend. A stored row only moves forward:
 * minutes never go down, stayed_to_end is never unset.
 */
export function planAttendee(person: Person, f: AttendeeFacts, s: { drawingTime: string; end: string; meetingId: string; orgId: string; sales?: boolean }): AttendeePlan {
  const a = attendance(asJoins(person.rows), s.drawingTime, s.end)
  const minutes = Math.round(a.minutes * 10) / 10
  const none: AttendeePlan = { contactId: person.contactId, matchedBy: person.matchedBy, minutes, attended: a.attended, stayedToEnd: a.stayed_to_end,
    eligible: false, insert: null, upgrade: null, tagsToAdd: [], moves: [], cardBefore: f.card, sales: false }
  if (!a.attended) return none
  const sm = f.stored?.metadata ?? {}
  const storedMin = Number(sm.minutes)
  const storedStayed = sm.stayed_to_end === true
  const effMinutes = f.stored && Number.isFinite(storedMin) ? Math.max(storedMin, minutes) : minutes
  const effStayed = storedStayed || a.stayed_to_end
  const firstJoin = person.rows.map((r) => r.join_time).sort()[0]
  const insert = f.stored ? null : {
    org_id: s.orgId, event: 'attended', at: firstJoin, source: PARTICIPANT_SOURCE, external_id: `zoom:${s.meetingId}`,
    metadata: { minutes, stayed_to_end: a.stayed_to_end, matched_by: person.matchedBy, meeting_id: s.meetingId },
  }
  const forward = !!f.stored && (effMinutes > (Number.isFinite(storedMin) ? storedMin : -1) || (effStayed && !storedStayed))
  const upgrade = forward ? { id: f.stored!.id, metadata: { ...sm, minutes: effMinutes, stayed_to_end: effStayed, matched_by: sm.matched_by ?? person.matchedBy } } : null
  const eligible = giveawayEligible({ attended: true, stayed_to_end: effStayed })
  const tagsToAdd = eligible && !f.tags.includes(TAGS.giveawayEligible) ? [TAGS.giveawayEligible] : []
  const moves: PipelineStageName[] = []
  let cur = f.card
  for (const t of (effStayed ? ['Attended', 'Stayed to End'] : ['Attended']) as PipelineStageName[]) {
    if (forwardMove(cur, t)) { moves.push(t); cur = t }
  }
  const sales = !!s.sales && salesPlacement(true, f)
  return { ...none, minutes: effMinutes, stayedToEnd: effStayed, eligible, insert, upgrade, tagsToAdd, moves, sales }
}

export const attendeeWritesNothing = (p: AttendeePlan) => !p.insert && !p.upgrade && !p.tagsToAdd.length && !p.moves.length && !p.sales

export interface ParticipantSummary {
  participantsRead: number
  rowsSkipped: number
  people: number
  matchedByEmail: number
  matchedByRegistrant: number
  matchedByName: number
  matchedByConfirmed: number
  unmatched: number
  attended: number
  stayedToEnd: number
  eligible: number
  upgrades: number
  newAttendedRows: number
  cardsToMove: number
  alreadyDone: number
  /** qualified attendees this write places in Sales at New Lead */
  salesToPlace: number
  /** qualified attendees the Sales step holds (a route listens on New Lead or the marker tag) */
  salesHeld: number
  /** notetaker bots left out of every count (inbox 026) */
  notetakers: number
}

export function summariseParticipants(read: number, skipped: number, plans: AttendeePlan[], unmatched: Unmatched[]): ParticipantSummary {
  const s: ParticipantSummary = { participantsRead: read, rowsSkipped: skipped, people: plans.length + unmatched.length, matchedByEmail: 0,
    matchedByRegistrant: 0, matchedByName: 0, matchedByConfirmed: 0, unmatched: unmatched.length, attended: 0, stayedToEnd: 0, eligible: 0, upgrades: 0,
    newAttendedRows: 0, cardsToMove: 0, alreadyDone: 0, salesToPlace: 0, salesHeld: 0, notetakers: 0 }
  for (const p of plans) {
    if (p.matchedBy === 'email') s.matchedByEmail++; else if (p.matchedBy === 'registrant') s.matchedByRegistrant++
    else if (p.matchedBy === 'confirmed') s.matchedByConfirmed++; else s.matchedByName++
    if (!p.attended) continue
    s.attended++
    if (p.stayedToEnd) s.stayedToEnd++
    if (p.eligible) s.eligible++
    if (p.upgrade) s.upgrades++
    if (p.insert) s.newAttendedRows++
    if (p.moves.length) s.cardsToMove++
    if (p.sales) s.salesToPlace++
    if (attendeeWritesNothing(p)) s.alreadyDone++
  }
  return s
}

export interface ParticipantPlan {
  plans: AttendeePlan[]
  unmatched: Unmatched[]
  summary: ParticipantSummary
  end: string | null
  warnings: string[]
  blockedBy: string[]
  problem: string | null
  /** the campaign's registrants (campaign tag), for the suggestions and the staff search */
  registrants: Registrant[]
  /** this meeting's stored attended rows, by contact id */
  stored: Map<string, { id: string; metadata: Record<string, unknown> }>
  /** the Sales Pipeline's New Lead stage id, or null when the step is stopped (salesProblem) */
  salesStageId: string | null
  /** why the Sales step is stopped: sales_pipeline_missing or sales_stage_missing; null when it runs */
  salesProblem: string | null
  /** active routes on the New Lead stage or the marker tag: the Sales step is held (the rest of the write goes on) */
  salesHeldBy: string[]
  /** notetaker bots' display names, left out of people, unmatched, attended and eligible */
  notetakers: string[]
}

/**
 * Reads everything the plan needs and plans every person. Writes nothing. Pairs confirmed earlier (metadata.confirms on
 * this meeting's attended rows) match as 'confirmed'; opts.confirm adds the one pair a Confirm is about to write.
 */
export async function planParticipantImport(db: SupabaseClient, orgId: string, settings: HubCyySettings, rows: PRow[], skipped: number,
  opts: { confirm?: { key: string; contactId: string } } = {}): Promise<ParticipantPlan> {
  const empty = (problem: string): ParticipantPlan => ({ plans: [], unmatched: [], summary: summariseParticipants(rows.length, skipped, [], []), end: null,
    warnings: [], blockedBy: [], problem, registrants: [], stored: new Map(), salesStageId: null, salesProblem: null, salesHeldBy: [], notetakers: [] })
  const pipelines = await loadPipelines(db, orgId)
  const cyy = cyyPipeline(pipelines)
  if (!cyy) return empty('pipeline_missing')
  if (!rows.length) return empty('no_rows')
  // notetaker bots are not people: out before anything is matched or counted (their joins still set the report's end)
  const { people: personRows, notetakers } = splitNotetakers(rows)
  const { end, noLeaveTimes } = reportEnd(rows)
  if (!end) return empty('no_rows')

  const contacts = await liveContacts(db, orgId)
  const byRegistrant = new Map<string, string>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await (db.from('contact_attribution').select('contact_id, zoom_registrant_id') as any)
      .eq('org_id', orgId).not('zoom_registrant_id', 'is', null).order('contact_id').range(from, from + 999)
    if (error) throw fail('contact_attribution', error)
    ;((data ?? []) as any[]).forEach((r) => byRegistrant.set(String(r.zoom_registrant_id), r.contact_id))
    if ((data ?? []).length < 1000) break
  }
  const meetingRows = await attendedRows(db, orgId, settings.meeting_id)
  const byConfirmed = new Map<string, string>()
  for (const r of meetingRows) for (const c of confirmsOf(r.metadata)) byConfirmed.set(c.key, r.contact_id)
  if (opts.confirm) byConfirmed.set(opts.confirm.key, opts.confirm.contactId)
  const ix: ParticipantIndex = { people: buildIndex(contacts), byRegistrant, byName: nameIndex(contacts), byConfirmed }
  const { people, unmatched } = groupParticipants(personRows, ix, end)

  const warnings: string[] = []
  if (noLeaveTimes) warnings.push('no_leave_times')
  const klav = await db.from('contact_attribution').select('contact_id', { count: 'exact', head: true }).eq('org_id', orgId).eq('source', 'klaviyo_cyy')
  if (klav.error) throw fail('contact_attribution', klav.error)
  if (!klav.count) warnings.push('no_klaviyo_rows')
  if (!byRegistrant.size) warnings.push('no_registrant_ids')

  const ids = people.map((p) => p.contactId)
  const stored = new Map<string, { id: string; metadata: Record<string, unknown> }>()
  for (const r of meetingRows) stored.set(r.contact_id, { id: r.id, metadata: r.metadata })
  const cards = await cardsFor(db, cyy.pipeline, ids)
  const tagsOf = new Map<string, string[]>(contacts.map((c) => [c.id, c.tags ?? []]))
  const emailOf = new Map<string, string | null>(contacts.map((c) => [c.id, c.email ?? null]))
  const routeKeys = await activeRouteKeys(db, orgId)

  // the Sales step (inbox 025): the stage by pipeline key and name, as the booking sync's route lookup resolves it
  const target = routeStage(pipelines, { pipeline_id: SALES_PIPELINE_KEY, stage_name: SALES_NEW_LEAD })
  const salesStageId = target.ok ? target.stage.id : null
  const salesProblem = target.ok ? null : target.reason === 'pipeline_unknown' ? 'sales_pipeline_missing' : 'sales_stage_missing'
  const salesHeldBy = salesStageId ? salesGuard(routeKeys, salesStageId) : []
  const salesPipe = target.ok ? pipelines.find((p) => p.id === target.pipeline.id) ?? null : null
  const salesCards = salesPipe ? await cardsFor(db, salesPipe, ids) : new Map<string, string>()
  const q2 = new Map<string, string | null>()
  for (const ch of chunks(ids, 200)) {
    const { data, error } = await db.from('contact_attribution').select('contact_id, q2').in('contact_id', ch)
    if (error) throw fail('contact_attribution', error)
    ;((data ?? []) as any[]).forEach((r) => q2.set(r.contact_id, r.q2 ?? null))
  }
  const testEmails = readTestEmails(settings.test_emails)
  const factsOf = (id: string): AttendeeFacts => ({ stored: stored.get(id) ?? null, tags: tagsOf.get(id) ?? [], card: cards.get(id) ?? null,
    q2: q2.get(id) ?? null, staffTest: isStaffTest(emailOf.get(id), { testEmails }), salesCard: salesCards.get(id) ?? null })
  const base = { drawingTime: settings.drawing_time, end, meetingId: settings.meeting_id, orgId }
  const plans = people.map((p) => planAttendee(p, factsOf(p.contactId), { ...base, sales: !!salesStageId && !salesHeldBy.length }))
  // held: who the Sales step would place if no route listened (shown on the screen as held)
  const salesHeld = salesHeldBy.length ? people.filter((p) => planAttendee(p, factsOf(p.contactId), { ...base, sales: true }).sales).length : 0
  const blockedBy = listeningRoutes(routeKeys, [TAGS.giveawayEligible], ATTENDANCE_STAGES.map((n) => cyy.stages.get(n)!.id))
  const registrants: Registrant[] = contacts.filter((c) => (c.tags ?? []).includes(activeCampaignTag() ?? TAGS.campaign))
    .map((c) => ({ id: c.id, first_name: c.first_name ?? null, last_name: c.last_name ?? null, email: c.email ?? null }))
  const summary = { ...summariseParticipants(rows.length, skipped, plans, unmatched), salesHeld, notetakers: notetakers.length }
  return { plans, unmatched, summary, end, warnings, blockedBy, problem: null, registrants, stored, salesStageId, salesProblem, salesHeldBy, notetakers }
}

/** This meeting's attended rows (id, contact, metadata). Reads only. */
export async function attendedRows(db: SupabaseClient, orgId: string, meetingId: string): Promise<Array<{ id: string; contact_id: string; metadata: Record<string, unknown> }>> {
  const out: Array<{ id: string; contact_id: string; metadata: Record<string, unknown> }> = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await (db.from('ad_events').select('id, contact_id, metadata').eq('org_id', orgId).eq('event', 'attended')
      .eq('external_id', `zoom:${meetingId}`) as any).order('id').range(from, from + 999)
    if (error) throw fail('ad_events', error)
    for (const r of (data ?? []) as any[]) out.push({ id: r.id, contact_id: r.contact_id, metadata: (r.metadata ?? {}) as Record<string, unknown> })
    if ((data ?? []).length < 1000) break
  }
  return out
}

/** The contact's card in the Choose Your Year pipeline and in the Sales Pipeline (stage names, or null) and tags. Reads only. */
export async function cardAndTags(db: SupabaseClient, orgId: string, contactId: string): Promise<{ card: string | null; tags: string[]; salesCard: string | null }> {
  const pipelines = await loadPipelines(db, orgId)
  const cyy = cyyPipeline(pipelines)
  const cards = cyy ? await cardsFor(db, cyy.pipeline, [contactId]) : new Map<string, string>()
  const sales = routeStage(pipelines, { pipeline_id: SALES_PIPELINE_KEY, stage_name: SALES_NEW_LEAD })
  const salesPipe = sales.ok ? pipelines.find((p) => p.id === sales.pipeline.id) ?? null : null
  const salesCards = salesPipe ? await cardsFor(db, salesPipe, [contactId]) : new Map<string, string>()
  const { data, error } = await db.from('contacts').select('tags').eq('id', contactId).maybeSingle()
  if (error) throw fail('contacts', error)
  return { card: cards.get(contactId) ?? null, tags: (((data as any)?.tags ?? []) as string[]), salesCard: salesCards.get(contactId) ?? null }
}

export interface UndoWriteResult { deleted: number; restored: number; tagsRemoved: number; cardMoved: boolean; salesRemoved: boolean; errors: Array<{ step: string; code: string }> }

/**
 * Undoes one confirm (zoom-match.ts planUndo): deletes the attended row it inserted (by id) or restores the row's
 * metadata, removes the tags it added that nothing else earns, and puts the card back (hub_pipeline_place, not only
 * forward) when it is still where the confirm put it. Touches nothing else.
 */
export async function writeUndo(db: SupabaseClient, orgId: string, contactId: string, u: UndoPlan): Promise<UndoWriteResult> {
  const res: UndoWriteResult = { deleted: 0, restored: 0, tagsRemoved: 0, cardMoved: false, salesRemoved: false, errors: [] }
  if (u.outcome !== 'undo') return res
  const err = (step: string, code: string | null | undefined) => res.errors.push({ step, code: code ?? 'unknown' })
  if (u.deleteId) {
    const { error } = await db.from('ad_events').delete().eq('id', u.deleteId).eq('contact_id', contactId).eq('event', 'attended')
    if (error) err('attended', error.code); else res.deleted++
  }
  if (u.restore) {
    const { error } = await db.from('ad_events').update({ metadata: u.restore.metadata }).eq('id', u.restore.id)
    if (error) err('attended', error.code); else res.restored++
  }
  if (u.removeTags.length) {
    const { data, error: rErr } = await db.from('contacts').select('tags').eq('id', contactId).maybeSingle()
    if (rErr) err('tags', rErr.code)
    else {
      const have: string[] = ((data as any)?.tags ?? []) as string[]
      const keep = have.filter((t) => !u.removeTags.includes(t))
      if (keep.length !== have.length) {
        const { error } = await db.from('contacts').update({ tags: keep }).eq('id', contactId)
        if (error) err('tags', error.code); else res.tagsRemoved += have.length - keep.length
      }
    }
  }
  if (u.cardTo) {
    try {
      const cyy = cyyPipeline(await loadPipelines(db, orgId))
      const stage = cyy?.stages.get(u.cardTo as PipelineStageName)
      if (!stage) err('pipeline', 'stage_missing')
      else { const r = await placeContact(db, contactId, stage.id, false, 'zoom_confirm_undo'); res.cardMoved = !!r.placed }
    } catch (e) { err('pipeline', (e as Error).message.replace(/^place: /, '')) }
  }
  // the Sales card this confirm placed, only while it is still at New Lead (planUndo decided); never another pipeline
  if (u.salesRemove) {
    try {
      const sales = routeStage(await loadPipelines(db, orgId), { pipeline_id: SALES_PIPELINE_KEY, stage_name: SALES_NEW_LEAD })
      if (!sales.ok) err('sales', sales.reason)
      else res.salesRemoved = await removeFromPipeline(db, contactId, sales.pipeline.id, null, 'zoom_confirm_undo')
    } catch (e) { err('sales', (e as Error).message) }
  }
  return res
}

export interface ParticipantWriteResult {
  attendedRows: number; upgraded: number; tagsAdded: number; cardsMoved: number; alreadyRecorded: number; unchanged: number; salesPlaced: number
  errors: Array<{ step: string; code: string }>
}

/** Writes the plan person by person. A failed step records the error and the rest continue. */
export async function writeParticipantImport(db: SupabaseClient, orgId: string, plan: ParticipantPlan): Promise<ParticipantWriteResult> {
  if (plan.problem || plan.blockedBy.length) throw new Error('participant import is not allowed to write')
  const res: ParticipantWriteResult = { attendedRows: 0, upgraded: 0, tagsAdded: 0, cardsMoved: 0, alreadyRecorded: 0, unchanged: 0, salesPlaced: 0, errors: [] }
  const pipelines = await loadPipelines(db, orgId)
  for (const p of plan.plans) {
    if (attendeeWritesNothing(p)) { res.unchanged++; continue }
    const err = (step: string, code: string | null | undefined) => res.errors.push({ step, code: code ?? 'unknown' })
    if (p.insert) {
      const { error } = await db.from('ad_events').insert({ ...p.insert, contact_id: p.contactId })
      if (error?.code === '23505') res.alreadyRecorded++
      else if (error) err('attended', error.code)
      else res.attendedRows++
    }
    if (p.upgrade) {
      const { error } = await db.from('ad_events').update({ metadata: p.upgrade.metadata }).eq('id', p.upgrade.id)
      if (error) err('upgrade', error.code); else res.upgraded++
    }
    if (p.tagsToAdd.length) {
      const t = await addMissingTags(db, p.contactId, p.tagsToAdd)
      if (t.code) err('tags', t.code); else res.tagsAdded += t.added
    }
    let moved = false
    for (const target of p.moves) {
      try {
        const r = await moveForward(db, orgId, p.contactId, target, 'zoom_participants', pipelines)
        if (r.done !== 'unchanged') moved = true
      } catch (e) { err('pipeline', (e as Error).message) }
    }
    if (moved) res.cardsMoved++
    // the Sales step: New Lead, forward only (anyone already in Sales stays where they are); the marker tag with it
    if (p.sales && plan.salesStageId && !plan.salesHeldBy.length) {
      try {
        const r = await placeContact(db, p.contactId, plan.salesStageId, true, SALES_SOURCE)
        if (r.placed) {
          res.salesPlaced++
          const t = await addMissingTags(db, p.contactId, [QUALIFIED_MARKER_TAG])
          if (t.code) err('sales_tag', t.code); else res.tagsAdded += t.added
        }
      } catch (e) { err('sales', (e as Error).message.replace(/^place: /, '')) }
    }
  }
  return res
}

/** One row of the giveaway eligible list (the attendance tab's "Download eligible list"). */
export interface EligibleRow { name: string; email: string | null; minutes: number | null; stayed_to_end: boolean }
/** The eligible list and how many were left out, by rule (counts only, no names). */
export interface EligibleList { rows: EligibleRow[]; leftOut: Record<ExclusionRule, number> }

/**
 * Reads only: the contacts tagged giveaway_eligible that have this meeting's attended row, with name, email, minutes
 * and stayed to end, sorted by name. A list only: it picks nothing (the winner is not drawn by the Hub, Cameron,
 * Dec 4 2026). Staff only, through the attendance write's answer; never logged.
 */
export async function eligibleList(db: SupabaseClient, orgId: string, meetingId: string,
  settings?: Pick<HubCyySettings, 'test_emails' | 'giveaway_excluded_emails'> | null): Promise<EligibleList> {
  const o = { testEmails: readTestEmails(settings?.test_emails), excludedEmails: readExcludedEmails(settings?.giveaway_excluded_emails) }
  const leftOut: Record<ExclusionRule, number> = { staff_or_test: 0, giveaway_excluded: 0 }
  const att = new Map<string, Record<string, unknown>>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await (db.from('ad_events').select('contact_id, metadata').eq('org_id', orgId).eq('event', 'attended')
      .eq('external_id', `zoom:${meetingId}`) as any).order('contact_id').range(from, from + 999)
    if (error) throw fail('ad_events', error)
    ;((data ?? []) as any[]).forEach((r) => att.set(r.contact_id, r.metadata ?? {}))
    if ((data ?? []).length < 1000) break
  }
  const out: EligibleRow[] = []
  for (const ch of chunks(Array.from(att.keys()), 200)) {
    const { data, error } = await db.from('contacts').select('id, first_name, last_name, email, tags').in('id', ch)
    if (error) throw fail('contacts', error)
    for (const c of (data ?? []) as any[]) {
      if (!((c.tags ?? []) as string[]).includes(TAGS.giveawayEligible)) continue
      const why = giveawayExclusion(c.email, o)
      if (why) { leftOut[why]++; continue }
      const m = att.get(c.id) ?? {}
      const minutes = Number(m.minutes)
      out.push({ name: [c.first_name, c.last_name].map((s: unknown) => String(s ?? '').trim()).filter((s: string) => s && s !== 'Unknown').join(' '),
        email: c.email ?? null, minutes: Number.isFinite(minutes) ? minutes : null, stayed_to_end: m.stayed_to_end === true })
    }
  }
  return { rows: out.sort((a, b) => a.name.localeCompare(b.name)), leftOut }
}
