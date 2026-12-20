// src/lib/ads/registrations.ts
//
// Choose Your Year registrations (hub-ingest inbox 015; Shane's ruling, Mon Dec 7 2026, 9:00 PM ET: "they are
// registrants. Build it so every Choose Your Year sign-up counts as a registrant no matter what touch came first. The
// first-touch row stays first touch (never overwritten). The registration is recorded on its own ... A booking alone
// never counts as a registration.").
//
// THE REGISTRATION RECORD is an ad_events row with event 'lead' (hub_255; no migration). One row per sign-up per
// source: contact_id, source (one of REGISTRATION_SOURCES), external_id (the source's own id for the sign-up, prefixed by
// source: klaviyo:<profile id or email>, zoom:<registrant id>, meta:<lead id>, live:<id>, workbook:<email>), at (the
// sign-up time), metadata.hook (the hook as hookFromUtm or the ad name gives it) and metadata.utm_content (raw, or null).
// A repeat delivery writes nothing: every writer looks the external_id up in the org before it plans a row, and the
// unique index ad_events_once (contact_id, event, coalesce(external_id, '')) answers 23505 to a race, which every writer
// counts as already recorded. The source prefix in external_id makes (source, source id) one key.
//
// First touch is a different thing and is never touched here: contact_attribution is written once per contact by the
// first sign-up or booking and never overwritten.
//
// PURE. No database, no network, no logging. The scorecard (/api/analytics/ads), the broadcasts sign-up tile and the
// Choose Your Year booking derivation (booking-events.ts) all count through this file.
import { TAGS, firstTouchTags, type HookValue, type Qualifiers } from '@/lib/ads/contract'

/** The ad_events event that is a registration record. */
export const REGISTRATION_EVENT = 'lead'

/** Every source that writes a registration record. */
export const REGISTRATION_SOURCES = ['klaviyo_cyy', 'zoom_direct', 'meta_lead_form', 'live_page', 'website_workbook'] as const
export type RegistrationSource = (typeof REGISTRATION_SOURCES)[number]

/**
 * The sources whose registration makes a WEBINAR registrant (the scorecard and the broadcasts tile). The workbook is a
 * download, not a webinar sign-up (Shane's ruling Dec 5 2026, Hub Ingest PR 128): its record exists and counts for the
 * booking derivation, never as a webinar registrant. The same list as roi.ts ROW_SOURCES.
 */
export const WEBINAR_REGISTRANT_SOURCES: readonly RegistrationSource[] = ['klaviyo_cyy', 'zoom_direct', 'meta_lead_form', 'live_page']

/** Staff and test sign-ups never count. The domains of staff addresses. */
export const STAFF_EMAIL_DOMAINS: readonly string[] = ['neuroprogeny.com', 'sensoriumneuro.com']
/** cyy_utm_source of a test sign-up (the Klaviyo import already skips such a row as test_profile). */
export const TEST_UTM_SOURCE_VALUE = 'test'

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase()

/**
 * THE staff-test rule. A sign-up is a staff test when its contact's email (or the sign-up's) is at a staff domain
 * (STAFF_EMAIL_DOMAINS, a subdomain too), has a plus tag that starts with "test" (ana+test@, ana+test2@), is in
 * hub_cyy.test_emails, or when the sign-up's utm_source is "test". Case and spaces ignored.
 */
export function isStaffTest(email: string | null | undefined, opts: { testEmails?: readonly string[]; utmSource?: string | null } = {}): boolean {
  if (norm(opts.utmSource) === TEST_UTM_SOURCE_VALUE) return true
  const e = norm(email)
  if (!e) return false
  const at = e.lastIndexOf('@')
  if (at < 1) return false
  const local = e.slice(0, at), domain = e.slice(at + 1)
  if (STAFF_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return true
  const plus = local.indexOf('+')
  if (plus >= 0 && local.slice(plus + 1).startsWith('test')) return true
  return (opts.testEmails ?? []).map(norm).includes(e)
}

/** Pure: hub_cyy.test_emails read leniently (absent or malformed is []). */
export function readTestEmails(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map(norm) : []
}

/** The hook as stored in metadata.hook: H0 to H7, W1, a hook code, or 'organic'. A tag (hook:H3) is read too. */
export function hookValue(hookOrTag: string | null | undefined): string {
  const s = String(hookOrTag ?? '').trim().replace(/^hook:/i, '')
  return s || 'organic'
}

export interface RegistrationInput {
  orgId: string
  source: RegistrationSource
  /** the source's own id for the sign-up, already prefixed (klaviyo:, zoom:, meta:, live:, workbook:) */
  externalId: string
  /** the sign-up time, ISO */
  at: string
  hook: HookValue | 'organic' | string
  utmContent: string | null | undefined
  /** the source's own extra fields (list id, form id, meeting id ...); never q1, q2, consent text or contact details */
  extra?: Record<string, unknown>
}

/** Pure: THE registration record (an ad_events insert without contact_id). */
export function registrationRecord(i: RegistrationInput): Record<string, unknown> {
  const utm = String(i.utmContent ?? '').trim()
  return {
    org_id: i.orgId, event: REGISTRATION_EVENT, at: i.at, source: i.source, external_id: i.externalId,
    metadata: { ...(i.extra ?? {}), hook: hookValue(i.hook), utm_content: utm || null },
  }
}

/**
 * Pure: the tags one sign-up adds besides the campaign tag (the caller adds that, always).
 *   no first touch yet  the first-touch tags: hook, warm:W1 and the q1 and q2 tags (firstTouchTags), as before;
 *   first touch exists  the sign-up's own hook tags only (hook:<hook>, warm:W1 for W1). An organic sign-up adds no
 *                       hook:organic to a contact that already has a first touch, and never q1 or q2 tags (those come
 *                       with the attribution row's answers).
 * Safe because tags only add (none is removed), contact_attribution is not written or read for it, and every tag a
 * writer adds is first checked against the active campaign routes (listeningRoutes): a route listening on it holds the
 * write back, so a tag never enrolls anyone.
 */
export function signupTags(hookAndWarm: readonly string[], q: Qualifiers, hasAttribution: boolean): string[] {
  if (!hasAttribution) return firstTouchTags([...hookAndWarm], q)
  return Array.from(new Set(hookAndWarm.filter((t) => t !== TAGS.hookOrganic)))
}

// ─── Counting ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RegistrationRow {
  contact_id: string
  event?: string | null
  source: string
  at: string
  external_id?: string | null
  metadata?: unknown
  created_at?: string | null
}
export interface RegistrantContact { id: string; email?: string | null }
export interface CountOptions {
  /** the sources that count (default WEBINAR_REGISTRANT_SOURCES) */
  sources?: readonly string[]
  /** hub_cyy.test_emails */
  testEmails?: readonly string[]
}

const meta = (r: RegistrationRow): Record<string, unknown> =>
  (r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? r.metadata : {}) as Record<string, unknown>

/** Pure: whether one row is a counted registration (the event, a counted source, a Choose Your Year form, not a staff test). */
export function isCountedRegistration(r: RegistrationRow, email: string | null | undefined, o: CountOptions = {}): boolean {
  if ((r.event ?? REGISTRATION_EVENT) !== REGISTRATION_EVENT) return false
  if (!(o.sources ?? WEBINAR_REGISTRANT_SOURCES).includes(r.source)) return false
  const m = meta(r)
  if (m.other_form === true) return false
  return !isStaffTest(email, { testEmails: o.testEmails, utmSource: typeof m.utm_source === 'string' ? m.utm_source : null })
}

const orderKey = (r: RegistrationRow) => [Date.parse(r.at), r.source, String(r.external_id ?? '')] as const
/** Pure: whether registration a comes before b (by at, then source, then external_id; an unreadable time sorts last). */
export function registrationBefore(a: RegistrationRow, b: RegistrationRow): boolean {
  const x = orderKey(a), y = orderKey(b)
  if (x[0] !== y[0]) return (Number.isFinite(x[0]) ? x[0] : Infinity) < (Number.isFinite(y[0]) ? y[0] : Infinity)
  return x[1] !== y[1] ? x[1] < y[1] : x[2] < y[2]
}

/**
 * Pure: THE registrants. A registrant is a distinct contact with at least one counted registration record; the record
 * credited is that contact's EARLIEST (by at, then source, then external_id, so the answer never depends on row order).
 * A booking is never a registration: only rows with event 'lead' from a registration source are read.
 * Returns contact id -> the credited row.
 */
export function registrantsOf(rows: readonly RegistrationRow[], contacts: readonly RegistrantContact[], o: CountOptions = {}): Map<string, RegistrationRow> {
  const emailOf = new Map(contacts.map((c) => [c.id, c.email ?? null]))
  const out = new Map<string, RegistrationRow>()
  const before = registrationBefore
  for (const r of rows) {
    if (!isCountedRegistration(r, emailOf.get(r.contact_id), o)) continue
    const had = out.get(r.contact_id)
    if (!had || before(r, had)) out.set(r.contact_id, r)
  }
  return out
}

export interface RegistrantCount { registrants: number; bySource: Record<string, number> }

/** Pure: the count, and the count per credited source (the source of each registrant's earliest registration). */
export function countRegistrants(rows: readonly RegistrationRow[], contacts: readonly RegistrantContact[], o: CountOptions = {}): RegistrantCount {
  const bySource: Record<string, number> = {}
  const regs = registrantsOf(rows, contacts, o)
  regs.forEach((r) => { bySource[r.source] = (bySource[r.source] ?? 0) + 1 })
  return { registrants: regs.size, bySource }
}

/**
 * Pure: the broadcasts sign-up tile's input. One utm_content per registrant whose credited registration's utm_content
 * is the hook (trimmed, case ignored), so one person is one sign-up. The tile counts the entries per hook.
 */
export function signupHooksOf(rows: readonly RegistrationRow[], contacts: readonly RegistrantContact[], o: CountOptions = {}): (string | null)[] {
  const out: (string | null)[] = []
  registrantsOf(rows, contacts, o).forEach((r) => {
    const u = meta(r).utm_content
    out.push(typeof u === 'string' ? u : null)
  })
  return out
}

/** The attribution shape the scorecard reads (roi.ts ScoreAttribution), declared here so this file imports nothing from roi.ts. */
// ─── The staff-only "other sign-ups" note (inbox 016) ────────────────────────────────────────────────────────────

/** How the contact card names each source. */
export const SOURCE_LABELS: Record<RegistrationSource, string> = {
  klaviyo_cyy: 'email', zoom_direct: 'Zoom', meta_lead_form: 'Meta form', live_page: 'live page', website_workbook: 'workbook',
}
export interface SignupLine { at: string; source: string; label: string; hook: string; credited: boolean }

/**
 * Pure: the contact card's note, STAFF ONLY (GET /api/ads/registrations, withStaff). Every registration record of one
 * contact, earliest first, with its date, source and hook, and which one is credited (the same registrantsOf that every
 * count uses, so the note can never disagree with the credit). Empty unless the contact has two or more: one sign-up
 * needs no note. Read only: it changes no credit, first-touch row, stage or count.
 */
export function signupsOf(rows: readonly RegistrationRow[], contactId: string): SignupLine[] {
  const mine = rows.filter((r) => r.contact_id === contactId && (r.event ?? REGISTRATION_EVENT) === REGISTRATION_EVENT
    && (REGISTRATION_SOURCES as readonly string[]).includes(r.source))
  if (mine.length < 2) return []
  const credited = registrantsOf(mine, [{ id: contactId }], { sources: REGISTRATION_SOURCES }).get(contactId) ?? null
  return mine.slice().sort((a, b) => (registrationBefore(a, b) ? -1 : registrationBefore(b, a) ? 1 : 0)).map((r) => {
    const m = meta(r)
    const hook = typeof m.hook === 'string' && m.hook.trim() ? m.hook.trim() : typeof m.utm_content === 'string' && m.utm_content.trim() ? m.utm_content.trim() : 'organic'
    return { at: r.at, source: r.source, label: SOURCE_LABELS[r.source as RegistrationSource] ?? r.source, hook, credited: r === credited }
  })
}

export interface Touch {
  contact_id: string; source: string; first_touch_at: string
  ad_name?: string | null; adset_name?: string | null; utm_content?: string | null
  created_at?: string | null; zoom_registrant_id?: string | null; q2?: string | null
}

/**
 * Pure: the scorecard's rows, from the registration records. For each registrant: one row whose source and time are
 * those of the credited (earliest) registration, whose hook fields come from that registration (its metadata, or the
 * contact's attribution row when that row has the same source, for a record written before metadata.hook existed), and
 * whose q2, created_at and zoom_registrant_id are the attribution row's. A contact with no counted registration is
 * left out, whatever its attribution says: the scorecard counts registrations, never first touches.
 */
export function registrationTouches(contacts: readonly RegistrantContact[], attribution: readonly Touch[], events: readonly RegistrationRow[],
  o: CountOptions = {}): Touch[] {
  const attrOf = new Map(attribution.map((a) => [a.contact_id, a]))
  const out: Touch[] = []
  registrantsOf(events, contacts, o).forEach((r, contactId) => {
    const a = attrOf.get(contactId)
    const m = meta(r)
    const same = !!a && a.source === r.source
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null)
    const zoom = r.source === 'zoom_direct' ? String(r.external_id ?? '').replace(/^zoom:(?:[a-z0-9_]+:)?/, '') || null : null
    out.push({
      contact_id: contactId, source: r.source, first_touch_at: r.at,
      ad_name: str(m.ad_name) ?? (same ? a!.ad_name ?? null : null),
      adset_name: str(m.adset_name) ?? (same ? a!.adset_name ?? null : null),
      utm_content: str(m.utm_content) ?? (same ? a!.utm_content ?? null : null),
      created_at: a?.created_at ?? r.created_at ?? null,
      zoom_registrant_id: a?.zoom_registrant_id ?? zoom,
      // another campaign's record carries its own answer (inbox 018 d); Dec 15's records have none, so first touch
      q2: str(m.q2) ?? a?.q2 ?? null,
    })
  })
  return out
}

// ─── Fill-in: records written before PR 139 (inbox 017 item 1) ─────────────────────────────────────────────────────

/** A registration record already in the org for the same source id. */
export interface ExistingLead { id: string; metadata?: unknown }
/** The keys a fill-in adds to an existing record (only keys it lacks), with the metadata it had. */
export interface LeadFill { id: string; base: Record<string, unknown>; add: Record<string, unknown> }
/** The value of metadata.filled_by on a live delivery (a backfill writes its run id). */
export const FILLED_BY_LIVE = 'live'

/**
 * Pure: the fill-in for a record written before PR 139 (no metadata.hook). Adds only the keys of the new record's
 * metadata that the old one lacks (hook, utm_content and the source's extras); never a key already present, never
 * contact_id, at, source or external_id. Null when there is no old record, it already has a hook, or nothing is missing.
 */
export function planFill(existing: ExistingLead | null | undefined, fresh: Record<string, unknown> | null | undefined): LeadFill | null {
  if (!existing || !fresh) return null
  const m = meta({ metadata: existing.metadata } as RegistrationRow)
  if (typeof m.hook === 'string' && m.hook.trim()) return null
  const add: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(meta({ metadata: fresh.metadata } as RegistrationRow))) {
    if (!(k in m) && v !== undefined) add[k] = v
  }
  return Object.keys(add).length ? { id: existing.id, base: { ...m }, add } : null
}

/**
 * Pure: the one update a fill-in makes, `update ad_events set <this> where id = fill.id`: metadata only, the old keys
 * kept, the added keys, metadata.filled_by (the run id or 'live') and metadata.filled_keys (what the rollback removes).
 */
export function fillUpdate(fill: LeadFill, by: string): { metadata: Record<string, unknown> } {
  return { metadata: { ...fill.base, ...fill.add, filled_by: by, filled_keys: Object.keys(fill.add) } }
}

// ─── The backfill's run stamp ────────────────────────────────────────────────────────────────────────────────────

/** A backfill run. Its id goes on every registration record it writes, with what it wrote for that sign-up. */
export interface RunStamp { id: string }
export interface RunWrote { contact: boolean; attribution: boolean; tags: string[]; card: boolean; consent: number }

/**
 * Pure: the registration record as a backfill run writes it: metadata.run_id and metadata.run_wrote (the contact
 * created or not, the first touch written or not, the tags added, the card placed or not, the consent grants recorded),
 * so the rollback removes exactly what the run added. Without a run, the record unchanged.
 */
export function stampRun(leadEvent: Record<string, unknown>, run: RunStamp | null | undefined, wrote: RunWrote): Record<string, unknown> {
  if (!run) return leadEvent
  const m = (leadEvent.metadata && typeof leadEvent.metadata === 'object' ? leadEvent.metadata : {}) as Record<string, unknown>
  return { ...leadEvent, metadata: { ...m, run_id: run.id, run_wrote: wrote } }
}
