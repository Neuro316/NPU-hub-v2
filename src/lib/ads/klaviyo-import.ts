// src/lib/ads/klaviyo-import.ts
// The Klaviyo list import for Choose Your Year Dec 15 (list "Choose Your Year Dec 15 Webinar", id Ry8nWX).
// Staff upload the Klaviyo CSV export; step one previews (writes nothing), step two writes after a staff click.
// Safe to run twice: the second run of the same file writes nothing.
//
// EVERY DECISION IS A PURE FUNCTION (parseCsv, mapHeaders, readRows, buildIndex, matchRow, decideConsent, planRow,
// listeningRoutes, summarise) so scripts/ads/ingest-tamper.cjs tests them with no database. The database layer
// (loadFacts, planImport, writeImport) only reads and writes what the plan says.
//
// ONE EXCEPTION (hub-campaigns inbox 023, Shane's go Dec 11 2026): a recorded SMS marketing grant from the text box enrolls
// the contact in the Choose Your Year text campaign named by hub_cyy.sms_campaign_id, through cyy-sms-enroll.ts only.
// Otherwise:
// NEVER SENDS, NEVER ENROLLS (Cameron, Dec 2 2026, "Klaviyo for everything"): the Hub never emails or texts these
// contacts for this event. This file does not call route_and_enroll, enroll, raise_entry_event, claim_send or any
// send route, and writes none of campaign_enrollments, sequence_enrollments, entry_events, form_submissions,
// lead_device_submissions or hub_lead_alerts (WRITE_TABLES and WRITE_RPCS below are the complete list, and the
// harness checks the source against them). Two database triggers can raise an entry event from what the import
// writes: a contacts UPDATE that adds a tag (hub_contacts_entry_events, 'tag:<slug>') and a new pipeline position
// (hub_positions_changed, 'stage:<stage id>'). An entry event enrolls only when an active campaign route listens on
// that exact key, so the write step refuses to run while any active route in the org listens on a tag the import
// adds or on the Registered stage, the one stage it places at (listeningRoutes). New contacts get their tags in the
// INSERT, which no trigger turns into an entry event.
// CALL TASKS: the route adds one more "write only what is missing" step after the write (src/lib/ads/call-tasks.ts),
// public.tasks only; a task insert raises no entry event.
//
// Logs carry counts, line numbers and error codes only: never a name, an email, a phone or an answer.
import { activeSettingsKey, activeCampaignKey, activeCampaignTag, activeEventAt, scopedExternalId, campaignMeta, FIRST_CAMPAIGN_KEY, UNASSIGNED_KEY } from '@/lib/campaigns/active'
import { recordOptOutDefaultEmail, recordSourceEmailOptOut } from '@/lib/marketing/opt-out-default'
import type { SupabaseClient } from '@supabase/supabase-js'
import { personKeys, last10 } from '@/lib/contacts/same-person'
import { isUsableEmail } from '@/lib/contacts/match'
import { toE164 } from '@/lib/phone'
import {
  TAGS, KLAVIYO_LIST_ID, hookFromUtm, hookTags, slugPart, klaviyoExternalId, supabaseProjectOf,
  KLAVIYO_IGNORED_COLUMNS, TEST_UTM_SOURCE, EMAIL_CONSENT_KIND, CYY_CONSENT_SOURCE, CONSENT_RULING_REF, SETTINGS_KEY,
  CYY_UNDER_BUTTON_TEXT, CYY_PRIVACY_URL, CYY_PAGE_URL, CYY_PAGE_READ_AT, KLAVIYO_CUSTOM_SOURCE, CYY_PAGE_VERSIONS,
  readPageVersions, readExtraHookCodes, pickPageVersion,
  type HookValue, type KlaviyoProfileRow, type KlaviyoEmailState, type ProjectInfo, type PageVersion, type VersionBy, type ConsentKind,
} from '@/lib/ads/contract'
import { cyyPipeline, forwardMove } from '@/lib/pipelines/live-show'
import { registrationRecord, signupTags, stampRun, planFill, fillUpdate, FILLED_BY_LIVE, type RunStamp, type ExistingLead, type LeadFill } from '@/lib/ads/registrations'
import { loadPipelines, placeContact } from '@/lib/pipelines/positions'
import { cyySmsEnroller, isSmsMarketingGrant } from '@/lib/ads/cyy-sms-enroll'

/** Tables this module writes, and RPCs it calls. Nothing else. */
export const WRITE_TABLES = ['contacts', 'contact_attribution', 'ad_events'] as const
export const WRITE_RPCS = ['record_consent', 'hub_pipeline_place'] as const
/** Read-only RPCs. */
export const READ_RPCS = ['consent_state'] as const

export const IMPORT_SOURCE = 'klaviyo_cyy'
/** contacts.source for a contact this import creates. Starts with 'import', so isImportedLead (src/lib/metrics/imported.ts) never counts it as a new arrival. */
export const CONTACT_SOURCE = 'import_klaviyo_cyy'
/**
 * record_consent source: the page the person ticked the box on, with the exact box text as text_shown (inbox 005,
 * Dec 3 2026). consent_events accepts any source when text_shown is not empty (hub_225 consent_events_check).
 */
export const CONSENT_SOURCE = CYY_CONSENT_SOURCE
export const MAX_ROWS = 5000

/**
 * The Supabase project THIS SERVER writes to: derived from the same public project URL its own client is built with
 * (src/lib/supabase.ts createAdminSupabase reads NEXT_PUBLIC_SUPABASE_URL). Read at run time; never from a file.
 */
export const serverProject = (): ProjectInfo => supabaseProjectOf(process.env.NEXT_PUBLIC_SUPABASE_URL)

// ─── CSV ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Pure: RFC 4180 CSV (quoted fields, doubled quotes, CR LF or LF, a leading BOM). Blank lines are dropped. */
export function parseCsv(text: string): string[][] {
  const s = String(text ?? '').replace(/^﻿/, '')
  const rows: string[][] = []
  let row: string[] = [], field = '', q = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++ } else q = false }
      else field += c
    } else if (c === '"') q = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.some((x) => x.trim() !== '')) rows.push(row)
      row = []
    } else field += c
  }
  row.push(field)
  if (row.some((x) => x.trim() !== '')) rows.push(row)
  return rows
}

// ─── Headers ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type Field = Exclude<keyof KlaviyoProfileRow, never> | 'phone_number'

/**
 * THE header mapping. Matched case-insensitively, ignoring spaces and underscores. The real export (Klaviyo's export
 * screen, Dec 3 2026) has Email, Klaviyo ID, First Name, Last Name, Phone Number, the standard columns in
 * KLAVIYO_IGNORED_COLUMNS, then the cyy_ properties that some profile has a value for. Every cyy_ column is optional:
 * a missing one is empty for every row and is shown as information only. phone_number (Klaviyo's own Phone Number)
 * is used only when cyy_mobile_phone is blank. The real list carries no email subscription column.
 */
export const HEADER_ALIASES: Record<Field, readonly string[]> = {
  email: ['email', 'email address', 'e-mail'],
  first_name: ['first name', 'firstname', 'first_name'],
  last_name: ['last name', 'lastname', 'last_name'],
  cyy_q1: ['cyy_q1'],
  cyy_q1_slug: ['cyy_q1_slug'],
  cyy_q2: ['cyy_q2'],
  cyy_q2_slug: ['cyy_q2_slug'],
  cyy_mobile_phone: ['cyy_mobile_phone'],
  cyy_sms_reminders_opt_in: ['cyy_sms_reminders_opt_in'],
  cyy_utm_source: ['cyy_utm_source'],
  cyy_utm_medium: ['cyy_utm_medium'],
  cyy_utm_campaign: ['cyy_utm_campaign'],
  cyy_utm_content: ['cyy_utm_content'],
  cyy_utm_term: ['cyy_utm_term'],
  cyy_referrer: ['cyy_referrer'],
  cyy_registered_at: ['cyy_registered_at'],
  cyy_signup_page: ['cyy_signup_page'],
  profile_id: ['klaviyo id', 'klaviyo profile id', 'profile id', 'profile_id', 'id'],
  email_state: ['email marketing consent', 'email consent', 'email subscription status', 'subscription status',
    'list subscription status', 'email_state', 'consent'],
  phone_number: ['phone number', 'phone'],
  cyy_consent_version: ['cyy_consent_version'],
  cyy_email_notice: ['cyy_email_notice'],
  cyy_sms_text: ['cyy_sms_text'],
  cyy_has_question: ['cyy_has_question'],
  cyy_question: ['cyy_question'],
  cyy_workshop: ['cyy_workshop'],
  cyy_stage: ['cyy_stage'],
  cyy_stage_slug: ['cyy_stage_slug'],
  cyy_lead_event_id: ['cyy_lead_event_id'],
}
/** The thank-you page's own fields (cyy_prep_*): kept by name on the registration record, whatever they are called. */
export const isPrepHeader = (h: string) => normHeader(h).startsWith('cyyprep')
export const REQUIRED_FIELDS: readonly Field[] = ['email']
/** Expected on this list; the preview names any not in this export as information ("treated as empty"), never as an error. */
export const EXPECTED_FIELDS: readonly Field[] = ['first_name', 'last_name', 'cyy_q1', 'cyy_q1_slug', 'cyy_q2', 'cyy_q2_slug',
  'cyy_mobile_phone', 'cyy_sms_reminders_opt_in', 'cyy_utm_source', 'cyy_utm_medium', 'cyy_utm_campaign', 'cyy_utm_content',
  'cyy_utm_term', 'cyy_referrer', 'cyy_registered_at', 'cyy_signup_page']

export const normHeader = (h: string) => String(h ?? '').replace(/^﻿/, '').toLowerCase().replace(/[\s_]+/g, '')

export interface HeaderMap {
  index: Partial<Record<Field, number>>
  /** headers outside the mapped fields, the cyy_ set and Klaviyo's known standard columns */
  unrecognised: string[]
  /** Klaviyo standard columns present and not used (ignored quietly) */
  ignored: string[]
  missingRequired: Field[]
  missingExpected: Field[]
}

/** Pure: which column holds which field. The first column matching a field wins; a later duplicate is unrecognised. */
export function mapHeaders(headers: string[]): HeaderMap {
  const lookup = new Map<string, Field>()
  ;(Object.keys(HEADER_ALIASES) as Field[]).forEach((f) => HEADER_ALIASES[f].forEach((a) => lookup.set(normHeader(a), f)))
  const known = new Set(KLAVIYO_IGNORED_COLUMNS.map(normHeader))
  const index: Partial<Record<Field, number>> = {}
  const unrecognised: string[] = [], ignored: string[] = []
  headers.forEach((h, i) => {
    const f = lookup.get(normHeader(h))
    if (f && index[f] === undefined) index[f] = i
    else if (known.has(normHeader(h))) ignored.push(String(h).trim())
    else if (String(h ?? '').trim() !== '' && !isPrepHeader(h)) unrecognised.push(String(h).trim())
  })
  return {
    index, unrecognised, ignored,
    missingRequired: REQUIRED_FIELDS.filter((f) => index[f] === undefined),
    missingExpected: EXPECTED_FIELDS.filter((f) => index[f] === undefined),
  }
}

// ─── Rows ────────────────────────────────────────────────────────────────────────────────────────────────────────

const TRUE = new Set(['true', 'yes', 'y', '1', 'on', 'checked', 'x', 't'])
const FALSE = new Set(['false', 'no', 'n', '0', 'off', 'unchecked', 'f'])
/** Pure: a checkbox value. '' or anything unknown is null (records nothing). */
export function parseBool(v: string | undefined): boolean | null {
  const s = String(v ?? '').trim().toLowerCase()
  return TRUE.has(s) ? true : FALSE.has(s) ? false : null
}

/** Pure: Klaviyo's email consent value. Anything not recognised is null with recognised=false (records nothing). */
export function emailStateOf(v: string | undefined): { state: KlaviyoEmailState | null; recognised: boolean } {
  const s = String(v ?? '').trim().toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '')
  if (s === 'subscribed' || s === 'true' || s === 'yes') return { state: 'subscribed', recognised: true }
  if (s === 'unsubscribed' || s === 'false' || s === 'no') return { state: 'unsubscribed', recognised: true }
  if (s.includes('suppress')) return { state: 'suppressed', recognised: true }
  if (s === 'never_subscribed' || s === 'not_subscribed' || s === 'never') return { state: 'never_subscribed', recognised: true }
  return { state: null, recognised: false }
}

/** Pure: an ISO timestamp, or null when it does not parse. */
export function isoOrNull(v: string | null | undefined): string | null {
  const s = String(v ?? '').trim()
  if (!s) return null
  const t = Date.parse(s)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

export interface ParsedRow { line: number; row: KlaviyoProfileRow; phone: string | null; prep?: Record<string, string> }
export interface Skipped { line: number; reason: 'no_email' | 'test_profile' | 'same_person_in_file' | 'too_many_rows' | 'other_workshop' }
export interface ReadResult {
  headers: HeaderMap
  rows: ParsedRow[]
  skipped: Skipped[]
  /** Rows whose email consent column held a value that is not recognised (consent recorded: none). */
  unrecognisedEmailState: number
  /** Whether the export carries an email subscription column at all. */
  hasEmailStateColumn: boolean
}

/** Pure: the CSV as rows. Line numbers are the file's (the header is line 1). */
/**
 * Pure: cyy_question (page v6, coordinator-inbox 045 item 1): trimmed and cut to 1,000 characters, or null. It goes only
 * into contact_attribution.qualifiers.question; never a tag, never logged, never sent to Meta.
 */
export const QUESTION_MAX = 1000
export function questionOf(v: string | undefined | null): string | null {
  const t = String(v ?? '').trim().slice(0, QUESTION_MAX).trim()
  return t || null
}

export function readRows(text: string): ReadResult {
  const grid = parseCsv(text)
  const headers = mapHeaders(grid[0] ?? [])
  const out: ReadResult = { headers, rows: [], skipped: [], unrecognisedEmailState: 0, hasEmailStateColumn: headers.index.email_state !== undefined }
  if (headers.missingRequired.length) return out
  const cell = (r: string[], f: Field) => { const i = headers.index[f]; return i === undefined ? undefined : r[i] }
  const str = (r: string[], f: Field) => { const v = String(cell(r, f) ?? '').trim(); return v === '' ? null : v.slice(0, 500) }
  for (let k = 1; k < grid.length; k++) {
    const r = grid[k], line = k + 1
    if (k > MAX_ROWS) { out.skipped.push({ line, reason: 'too_many_rows' }); continue }
    const email = String(cell(r, 'email') ?? '').trim().toLowerCase()
    if (!isUsableEmail(email)) { out.skipped.push({ line, reason: 'no_email' }); continue }
    if (String(cell(r, 'cyy_utm_source') ?? '').trim().toLowerCase() === TEST_UTM_SOURCE) { out.skipped.push({ line, reason: 'test_profile' }); continue }
    let email_state: KlaviyoEmailState | null = null
    if (out.hasEmailStateColumn) {
      const es = emailStateOf(cell(r, 'email_state'))
      email_state = es.state ?? 'never_subscribed'
      if (!es.recognised) out.unrecognisedEmailState++
    }
    const phoneRaw = str(r, 'cyy_mobile_phone') ?? str(r, 'phone_number')
    const phone = phoneRaw ? (toE164(phoneRaw) || null) : null
    const prep = Object.fromEntries((grid[0] ?? []).map((h, i) => [String(h).trim(), String(r[i] ?? '').trim().slice(0, 500)] as const).filter(([h, v]) => isPrepHeader(h) && v))
    out.rows.push({
      line, phone, prep,
      row: {
        email,
        first_name: str(r, 'first_name'), last_name: str(r, 'last_name'),
        cyy_q1: str(r, 'cyy_q1'), cyy_q1_slug: str(r, 'cyy_q1_slug'), cyy_q2: str(r, 'cyy_q2'), cyy_q2_slug: str(r, 'cyy_q2_slug'),
        cyy_mobile_phone: str(r, 'cyy_mobile_phone'),
        cyy_sms_reminders_opt_in: parseBool(cell(r, 'cyy_sms_reminders_opt_in')),
        cyy_utm_source: str(r, 'cyy_utm_source'), cyy_utm_medium: str(r, 'cyy_utm_medium'), cyy_utm_campaign: str(r, 'cyy_utm_campaign'),
        cyy_utm_content: str(r, 'cyy_utm_content'), cyy_utm_term: str(r, 'cyy_utm_term'),
        cyy_referrer: str(r, 'cyy_referrer'), cyy_registered_at: str(r, 'cyy_registered_at'), cyy_signup_page: str(r, 'cyy_signup_page'),
        profile_id: str(r, 'profile_id'), email_state,
        cyy_consent_version: str(r, 'cyy_consent_version'), cyy_email_notice: str(r, 'cyy_email_notice'), cyy_sms_text: str(r, 'cyy_sms_text'),
        cyy_has_question: parseBool(cell(r, 'cyy_has_question')), cyy_question: questionOf(cell(r, 'cyy_question')),
        cyy_workshop: str(r, 'cyy_workshop'), cyy_stage: str(r, 'cyy_stage'), cyy_stage_slug: str(r, 'cyy_stage_slug'), cyy_lead_event_id: str(r, 'cyy_lead_event_id'),
      },
    })
  }
  // the same person twice in one file (same email, or same phone): the first row stands
  const seen = new Set<string>()
  out.rows = out.rows.filter((p) => {
    const keys = personKeys({ id: String(p.line), email: p.row.email, phone: p.phone })
    if (keys.some((k) => seen.has(k))) { out.skipped.push({ line: p.line, reason: 'same_person_in_file' }); return false }
    keys.forEach((k) => seen.add(k))
    return true
  })
  out.skipped.sort((a, b) => a.line - b.line)
  return out
}

// ─── Matching (the same-person rule, read only) ──────────────────────────────────────────────────────────────────

export interface ContactSnap {
  id: string
  email: string | null
  phone: string | null
  custom_fields?: unknown
  tags: string[] | null
  created_at: string
  do_not_contact?: boolean | null
  first_name?: string | null
  last_name?: string | null
}

/** Pure: person key -> the OLDEST live contact holding it. */
export function buildIndex(contacts: ContactSnap[]): Map<string, ContactSnap> {
  const idx = new Map<string, ContactSnap>()
  const sorted = contacts.slice().sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1))
  for (const c of sorted) for (const k of personKeys(c)) if (!idx.has(k)) idx.set(k, c)
  return idx
}

/** Pure: email first (the contact's email or an alt email), then phone by last 10 digits. */
export function matchRow(idx: Map<string, ContactSnap>, email: string, phone: string | null): ContactSnap | null {
  const byEmail = idx.get(`e:${email.trim().toLowerCase()}`)
  if (byEmail) return byEmail
  const p = last10(phone)
  return p ? idx.get(`p:${p}`) ?? null : null
}

// ─── Consent (never downgraded; a no is never overwritten to a yes) ──────────────────────────────────────────────

export interface ConsentFacts {
  /** consent_state(...).reason, or null for a contact not yet created */
  emailMarketing: string | null
  /** consent_state email service reason (optional; null when not read) */
  emailService?: string | null
  smsMarketing: string | null
  smsService: string | null
  suppressedEmail: boolean
  suppressedSms: boolean
  doNotContact: boolean
  /** the contact's phone has the same last 10 digits as the row's phone */
  phoneMatches: boolean
}
/** One grant to record, with the exact words the person saw (text) and the page version they saw them on. */
export interface ConsentGrant {
  channel: 'email' | 'sms'
  kind: ConsentKind
  text: string
  /** the page version's effective_at */
  version: string
  consent_version: string | null
  by: VersionBy
  /** the text came from the Klaviyo profile (cyy_email_notice, cyy_sms_text) or from the page version */
  text_from: 'profile' | 'page_version'
  shown_as: 'checkbox' | 'notice'
}

/** What one row's sign-up page said: its page version and the texts to record (the profile's own, when it sent them). */
export interface Wording {
  version: PageVersion
  by: VersionBy
  email: { text: string; from: 'profile' | 'page_version' }
  sms: { text: string; from: 'profile' | 'page_version' }
}

/**
 * Pure: the wording one sign-up saw (coordinator-inbox 033; Klaviyo properties preferred, coordinator Dec 4 2026).
 * Null when the row names a cyy_consent_version that no page version has: nothing is recorded for that row.
 */
export function wordingOf(row: KlaviyoProfileRow, versions: readonly PageVersion[]): Wording | null {
  const p = pickPageVersion(versions, row.cyy_registered_at, row.cyy_consent_version)
  if (!p) return null
  const own = (v: string | null | undefined) => String(v ?? '').trim()
  return {
    version: p.version, by: p.by,
    email: own(row.cyy_email_notice) ? { text: own(row.cyy_email_notice), from: 'profile' } : { text: p.version.email_text, from: 'page_version' },
    sms: own(row.cyy_sms_text) ? { text: own(row.cyy_sms_text), from: 'profile' } : { text: p.version.sms_text, from: 'page_version' },
  }
}

/** Pure: a consent_state reason that is a revocation (either kind). Shared with the Meta lead path (meta-leads.ts). */
export const revoked = (r: string | null | undefined) => String(r ?? '').endsWith('_revoked')

/** Pure: whether consent of `kind` is already in force, from consent_state's reasons for marketing and service. Shared with meta-leads.ts. */
export const alreadyGranted = (kind: 'marketing' | 'service', marketing: string | null | undefined, service: string | null | undefined) =>
  kind === 'marketing' ? marketing === 'marketing_granted' : service === 'service_granted' || service === 'marketing_grant_covers_service'

/**
 * Pure: which grants to record, each with the words of the sign-up's own page version (wordingOf). Email is marketing
 * in every version (EMAIL_CONSENT_KIND, ruled); the SMS kind is the version's sms_kind. Unticked, absent, unsubscribed,
 * suppressed or never subscribed records nothing. A revocation of either kind on the channel blocks the grant. An
 * unknown cyy_consent_version records nothing for the row. `versions` defaults to the built-in CYY_PAGE_VERSIONS.
 */
export function decideConsent(row: KlaviyoProfileRow, f: ConsentFacts, versions: readonly PageVersion[] = CYY_PAGE_VERSIONS): { grants: ConsentGrant[]; skipped: string[]; enrollExisting: boolean } {
  const grants: ConsentGrant[] = [], skipped: string[] = []
  let enrollExisting = false
  const w = wordingOf(row, versions)
  const grant = (channel: 'email' | 'sms', kind: ConsentKind): ConsentGrant => ({
    channel, kind, text: w![channel].text, version: w!.version.effective_at, consent_version: w!.version.consent_version ?? null, by: w!.by,
    text_from: w![channel].from, shown_as: channel === 'sms' ? 'checkbox' : w!.version.email_shown_as ?? 'checkbox',
  })
  // email: the export's state; no subscription column (the real list) means a row on this list is subscribed
  const state = row.email_state ?? 'subscribed'
  if (state === 'subscribed') {
    if (!w) skipped.push('email:consent_version_unknown')
    else if (f.doNotContact) skipped.push('email:do_not_contact')
    else if (revoked(f.emailMarketing) || revoked(f.emailService)) skipped.push('email:opted_out')
    else if (f.suppressedEmail) skipped.push('email:suppressed')
    else if (alreadyGranted(EMAIL_CONSENT_KIND, f.emailMarketing, f.emailService)) skipped.push('email:already_granted')
    else grants.push(grant('email', EMAIL_CONSENT_KIND))
  } else skipped.push(`email:${state}`)
  // sms: the reminders box
  if (row.cyy_sms_reminders_opt_in === true) {
    if (!w) skipped.push('sms:consent_version_unknown')
    else if (!f.phoneMatches) skipped.push('sms:phone_differs')
    else if (f.doNotContact) skipped.push('sms:do_not_contact')
    else if (revoked(f.smsMarketing) || revoked(f.smsService)) skipped.push('sms:opted_out')
    else if (f.suppressedSms) skipped.push('sms:suppressed')
    else if (alreadyGranted(w.version.sms_kind, f.smsMarketing, f.smsService)) {
      // standing text consent (Dec 15) counts for this sign-up's texts (Cameron, Dec 26): no second grant, but it enrolls
      skipped.push('sms:already_granted')
      enrollExisting = w.version.sms_kind === 'marketing'
    }
    else grants.push(grant('sms', w.version.sms_kind))
  }
  return { grants, skipped, enrollExisting }
}

/**
 * Pure: THE record_consent arguments for one grant: the page as the source and, as text_shown, the exact words the
 * page showed this person when they signed up (the grant's text, from its page version or the profile). The evidence
 * holds the list id, Klaviyo's custom_source, the page URL, the CSV line, which box or notice, the under-button line
 * with the privacy link, the page version's effective_at, how it was picked, and the ruling reference.
 */
export function consentArgs(g: ConsentGrant, contactId: string, line: number, row: KlaviyoProfileRow, actor: string | null): Record<string, unknown> {
  const sms = g.channel === 'sms'
  return {
    p_contact: contactId, p_channel: g.channel, p_kind: g.kind, p_action: 'granted', p_basis: 'express_consent',
    p_source: CONSENT_SOURCE, p_text_shown: g.text,
    p_evidence: {
      origin: IMPORT_SOURCE, list_id: KLAVIYO_LIST_ID, custom_source: KLAVIYO_CUSTOM_SOURCE, page_url: CYY_PAGE_URL, line,
      box: sms ? 'sms_consent' : g.shown_as === 'notice' ? 'email_notice' : 'email_consent',
      property: sms ? 'cyy_sms_reminders_opt_in' : 'list_subscription',
      under_button: CYY_UNDER_BUTTON_TEXT, privacy_url: CYY_PRIVACY_URL, text_read_at: CYY_PAGE_READ_AT,
      email_state: row.email_state ?? 'no_column', registered_at: row.cyy_registered_at ?? null,
      page_version_effective_at: g.version, consent_version: g.consent_version, version_by: g.by, text_from: g.text_from,
      ruling: CONSENT_RULING_REF,
    },
    p_actor: actor,
  }
}

// ─── The plan for one row ────────────────────────────────────────────────────────────────────────────────────────

export interface RowFacts {
  contact: ContactSnap | null
  hasAttribution: boolean
  /** stage name of the contact's card in Choose Your Year Dec 15, or null */
  card: string | null
  enrolled: boolean
  leadRecorded: boolean
  /** that record, when leadRecorded (its id and metadata, for the fill-in) */
  leadExisting?: ExistingLead | null
  consent: ConsentFacts
}

export interface RowPlan {
  line: number
  match: 'new' | 'matched'
  contactId: string | null
  hook: HookValue | 'organic'
  create: Record<string, unknown> | null
  attribution: Record<string, unknown> | null
  /** tags to add to an existing contact (a new contact carries its tags in `create`) */
  tagsToAdd: string[]
  /** every tag this row writes, new or existing contact */
  tagsWritten: string[]
  existingClient: boolean
  consent: ConsentGrant[]
  consentSkipped: string[]
  /** the text box is ticked and the contact already holds SMS marketing consent that is in force: enroll without a new grant */
  smsEnrollExisting: boolean
  leadEvent: Record<string, unknown> | null
  /** the record already there lacks a hook: the keys to add to it (registrations.ts planFill), or null */
  leadFill: LeadFill | null
  place: boolean
}

const qSlug = (slug: string | null | undefined, label: string | null | undefined) => slugPart(String(slug || label || '')) || null

/** What the org's hub_cyy says for this import: the page versions and the extra hook codes in force. */
export interface ImportSettings { versions: readonly PageVersion[]; extraHookCodes: readonly string[] }
export const DEFAULT_IMPORT_SETTINGS: ImportSettings = { versions: CYY_PAGE_VERSIONS, extraHookCodes: [] }

/**
 * What another campaign's record keeps about its own sign-up (inbox 018 c, d): the campaign, this sign-up's answers
 * (first touch stays in contact_attribution), the page's stage and prep fields and its UTMs. Nothing for Dec 15.
 */
function campaignAnswers(p: ParsedRow, q1: string | null, q2: string | null): Record<string, unknown> {
  const meta = campaignMeta()
  if (!meta.campaign) return {}
  const r = p.row
  const kept = { q1, q2, question: r.cyy_question, workshop: r.cyy_workshop, stage: r.cyy_stage, stage_slug: r.cyy_stage_slug, lead_event_id: r.cyy_lead_event_id,
    utm_medium: r.cyy_utm_medium, utm_campaign: r.cyy_utm_campaign, utm_term: r.cyy_utm_term }
  return { ...meta, ...Object.fromEntries(Object.entries(kept).filter(([, v]) => v)), ...(p.prep && Object.keys(p.prep).length ? { prep: p.prep } : {}) }
}

/**
 * Pure: whether a row of a staff import belongs to the campaign it runs in. A row that names another workshop (its
 * cyy_workshop date, else a cyy_ utm_campaign) is left for that campaign. Inside a campaign other than Dec 15, a row
 * that names nothing is left too.
 */
export function rowBelongs(row: KlaviyoProfileRow, key: string, workshopDate: string): boolean {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(String(row.cyy_workshop ?? '').trim())?.[0]
  if (day) return day === workshopDate
  const utm = String(row.cyy_utm_campaign ?? '').trim().toLowerCase()
  if (utm.startsWith('cyy_')) return utm === key
  return key === FIRST_CAMPAIGN_KEY
}

/** Pure: everything one row writes, given what is already there. */
export function planRow(p: ParsedRow, orgId: string, f: RowFacts, nowIso: string, cfg: ImportSettings = DEFAULT_IMPORT_SETTINGS): RowPlan {
  const r = p.row
  const hook = hookFromUtm(r.cyy_utm_content, cfg.extraHookCodes)
  const q1 = qSlug(r.cyy_q1_slug, r.cyy_q1), q2 = qSlug(r.cyy_q2_slug, r.cyy_q2)
  const at = isoOrNull(r.cyy_registered_at) ?? nowIso
  // the sign-up's tags: first-touch tags for a contact with no first touch, else its own hook tags (registrations.ts)
  const first = signupTags(hookTags(hook), { q1: q1 ?? undefined, q2: q2 ?? undefined }, f.hasAttribution)
  const tag = activeCampaignTag()
  const want = Array.from(new Set([...(tag ? [tag] : []), ...first, ...(f.enrolled ? [TAGS.existingClient] : [])]))
  const have = f.contact?.tags ?? []
  const tagsToAdd = f.contact ? want.filter((t) => !have.includes(t)) : []
  const utm = { utm_source: r.cyy_utm_source ?? null, utm_medium: r.cyy_utm_medium ?? null, utm_campaign: r.cyy_utm_campaign ?? null,
    utm_content: r.cyy_utm_content ?? null, utm_term: r.cyy_utm_term ?? null }
  const anyUtm = Object.keys(utm).some((k) => (utm as Record<string, string | null>)[k])
  const create = f.contact ? null : {
    org_id: orgId, first_name: r.first_name || 'Unknown', last_name: r.last_name || '', email: r.email, phone: p.phone,
    source: CONTACT_SOURCE, acquisition_source: IMPORT_SOURCE,
    acquisition_utm: anyUtm ? Object.fromEntries(Object.keys(utm).filter((k) => (utm as any)[k]).map((k) => [k, (utm as any)[k]])) : null,
    tags: want,
  }
  const attribution = f.hasAttribution ? null : {
    org_id: orgId, source: IMPORT_SOURCE, platform: null, ...utm, q1, q2,
    qualifiers: { q1: r.cyy_q1 ?? null, q1_slug: r.cyy_q1_slug ?? null, q2: r.cyy_q2 ?? null, q2_slug: r.cyy_q2_slug ?? null,
      ...(r.cyy_question ? { question: r.cyy_question } : {}) },
    first_touch_at: at, landed_via: r.cyy_signup_page ?? null,
  }
  const c = decideConsent(r, f.consent, cfg.versions)
  // the registration record: one per sign-up (klaviyo:<profile id or email>), whatever touch came first
  const record = registrationRecord({
    orgId, source: IMPORT_SOURCE, externalId: scopedExternalId(klaviyoExternalId(r)), at, hook, utmContent: r.cyy_utm_content,
    extra: { list_id: KLAVIYO_LIST_ID, signup_page: r.cyy_signup_page ?? null, referrer: r.cyy_referrer ?? null, utm_source: r.cyy_utm_source ?? null,
      ...campaignAnswers(p, q1, q2) },
  })
  return {
    line: p.line, match: f.contact ? 'matched' : 'new', contactId: f.contact?.id ?? null, hook,
    create, attribution, tagsToAdd, tagsWritten: f.contact ? tagsToAdd : want, existingClient: f.enrolled,
    consent: c.grants, consentSkipped: c.skipped, smsEnrollExisting: c.enrollExisting,
    leadEvent: f.leadRecorded ? null : record,
    leadFill: f.leadRecorded ? planFill(f.leadExisting, record) : null,
    place: activeCampaignKey() !== UNASSIGNED_KEY && forwardMove(f.card, 'Registered') !== null,
  }
}

/** Pure: true when the row writes nothing. */
export const writesNothing = (p: RowPlan) => !p.create && !p.attribution && !p.tagsToAdd.length && !p.consent.length && !p.smsEnrollExisting && !p.leadEvent && !p.leadFill && !p.place

/**
 * Pure: the active campaign routes that would turn what the import writes into an enrollment: a 'tag:<slug>' route
 * for any tag it writes, or a 'stage:<id>' route for a stage it places at (the Klaviyo import and the registrant sync:
 * Registered; the attendance import: Attended and Stayed to End). Any hit blocks the write step.
 */
export function listeningRoutes(routeKeys: string[], tagsWritten: string[], cyyStageIds: string[]): string[] {
  const keys = new Set([...tagsWritten.map((t) => `tag:${slugPart(t)}`), ...cyyStageIds.map((id) => `stage:${id}`)])
  return Array.from(new Set(routeKeys.filter((k) => keys.has(k)))).sort()
}

/** The grants one page version would record. */
export interface VersionCount { effective_at: string; consent_version: string | null; email: number; sms_service: number; sms_marketing: number; text_from_profile: number }

export interface Summary {
  rowsRead: number
  newContacts: number
  matchedContacts: number
  skipped: Record<string, number>
  hooks: Record<string, number>
  /** the non-empty cyy_utm_content values read as organic (no known hook or code), with their counts */
  organicUtm: Record<string, number>
  consent: { emailGrants: number; smsGrants: number; skipped: Record<string, number>; unrecognisedEmailState: number; byVersion: VersionCount[] }
  attributionRows: number
  leadEvents: number
  /** records already there, written before PR 139, that get their hook filled in */
  leadsToFill: number
  cardsPlaced: number
  tagsAdded: number
  existingClients: number
  nothingToWrite: number
}

const bump = (o: Record<string, number>, k: string) => { o[k] = (o[k] ?? 0) + 1 }

/** Pure: the preview's counts. `versions` lists every page version in force, so a version with no grants shows 0. */
export function summarise(read: ReadResult, plans: RowPlan[], versions: readonly PageVersion[] = CYY_PAGE_VERSIONS): Summary {
  const s: Summary = {
    rowsRead: read.rows.length + read.skipped.length, newContacts: 0, matchedContacts: 0, skipped: {}, hooks: {}, organicUtm: {},
    consent: { emailGrants: 0, smsGrants: 0, skipped: {}, unrecognisedEmailState: read.unrecognisedEmailState,
      byVersion: versions.map((v) => ({ effective_at: v.effective_at, consent_version: v.consent_version ?? null, email: 0, sms_service: 0, sms_marketing: 0, text_from_profile: 0 })) },
    attributionRows: 0, leadEvents: 0, leadsToFill: 0, cardsPlaced: 0, tagsAdded: 0, existingClients: 0, nothingToWrite: 0,
  }
  read.skipped.forEach((k) => bump(s.skipped, k.reason))
  const utmOf = new Map(read.rows.map((r) => [r.line, String(r.row.cyy_utm_content ?? '').trim()]))
  for (const p of plans) {
    if (p.match === 'new') s.newContacts++; else s.matchedContacts++
    bump(s.hooks, p.hook)
    if (p.hook === 'organic' && utmOf.get(p.line)) bump(s.organicUtm, utmOf.get(p.line)!)
    p.consent.forEach((g) => {
      if (g.channel === 'email') s.consent.emailGrants++; else s.consent.smsGrants++
      const vc = s.consent.byVersion.find((x) => x.effective_at === g.version)
      if (!vc) return
      if (g.channel === 'email') vc.email++; else if (g.kind === 'marketing') vc.sms_marketing++; else vc.sms_service++
      if (g.text_from === 'profile') vc.text_from_profile++
    })
    p.consentSkipped.forEach((k) => bump(s.consent.skipped, k))
    if (p.attribution) s.attributionRows++
    if (p.leadEvent) s.leadEvents++
    if (p.leadFill) s.leadsToFill++
    if (p.place) s.cardsPlaced++
    s.tagsAdded += p.tagsWritten.length
    if (p.existingClient) s.existingClients++
    if (writesNothing(p)) s.nothingToWrite++
  }
  return s
}

// ─── Database: reads ─────────────────────────────────────────────────────────────────────────────────────────────

export const chunks = <T,>(a: T[], n: number): T[][] => { const o: T[][] = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o }
const fail = (what: string, e: { code?: string } | null) => new Error(`${what} read: ${e?.code ?? 'unknown'}`)

export async function liveContacts(db: SupabaseClient, orgId: string): Promise<ContactSnap[]> {
  const list: ContactSnap[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await (db.from('contacts').select('id, email, phone, custom_fields, tags, created_at, do_not_contact, first_name, last_name') as any)
      .eq('org_id', orgId).is('merged_into_id', null).is('archived_at', null).order('id').range(from, from + 999)
    if (error) throw fail('contacts', error)
    list.push(...((data ?? []) as ContactSnap[]))
    if ((data ?? []).length < 1000) break
  }
  return list
}

/**
 * THE existing_client lookup, shared by every import (Klaviyo list, Zoom registrants): the lowercased emails of every
 * profile with any enrollments row (as src/lib/marketing/exits.ts reads 'enrollment'). CASE-INSENSITIVE: it reads the
 * enrolled profiles and compares lowercased, so a profile stored as Jane@Example.com is found for jane@example.com
 * (report 005: the old `.in('email', ...)` lookup missed it). Callers test `set.has(email.toLowerCase())`.
 */
export async function existingClientEmails(db: SupabaseClient): Promise<Set<string>> {
  const users = new Set<string>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await (db.from('enrollments').select('user_id') as any).order('user_id').range(from, from + 999)
    if (error) throw fail('enrollments', error)
    ;((data ?? []) as any[]).forEach((e) => { if (e.user_id) users.add(String(e.user_id)) })
    if ((data ?? []).length < 1000) break
  }
  const out = new Set<string>()
  for (const ch of chunks(Array.from(users), 200)) {
    const { data, error } = await db.from('profiles').select('id, email').in('id', ch)
    if (error) throw fail('profiles', error)
    ;((data ?? []) as any[]).forEach((p) => { const e = String(p.email ?? '').trim().toLowerCase(); if (e) out.add(e) })
  }
  return out
}

/** THE contact insert both imports use (service role). The tags ride in the INSERT, which raises no entry event. */
export async function createContact(
  db: SupabaseClient, row: Record<string, unknown>, opts: { optedOut?: boolean } = {},
): Promise<{ id: string | null; code: string | null }> {
  const { data, error } = await db.from('contacts').insert(row).select('id').single()
  if (error || !data) return { id: null, code: error?.code ?? 'unknown' }
  // Shane's ruling, Dec 16 2026: a contact who comes into the Hub is emailable unless the source says they opted out
  // (src/lib/marketing/opt-out-default.ts). Never throws, never fails the create.
  await recordOptOutDefaultEmail(db, (data as any).id as string, `intake:${String(row.source ?? 'ads')}`, opts)
  return { id: (data as any).id as string, code: null }
}

/** Adds the tags a contact lacks (never removes one). Re-reads the row so a tag added meanwhile is kept. */
export async function addMissingTags(db: SupabaseClient, contactId: string, tags: string[]): Promise<{ added: number; code: string | null }> {
  if (!tags.length) return { added: 0, code: null }
  const { data: cur, error: rErr } = await db.from('contacts').select('tags').eq('id', contactId).maybeSingle()
  if (rErr) return { added: 0, code: rErr.code ?? 'unknown' }
  const have: string[] = ((cur as any)?.tags ?? []) as string[]
  const missing = tags.filter((t) => !have.includes(t))
  if (!missing.length) return { added: 0, code: null }
  const { error } = await db.from('contacts').update({ tags: [...have, ...missing] }).eq('id', contactId)
  return error ? { added: 0, code: error.code ?? 'unknown' } : { added: missing.length, code: null }
}

export interface ImportPlan {
  read: ReadResult
  plans: RowPlan[]
  summary: Summary
  /** route keys that block the write step; empty when it may run */
  blockedBy: string[]
  /** why the import cannot run at all (hub_255 not applied, header missing, hub_cyy malformed), or null */
  problem: string | null
  /** the exact words of a settings problem (page_versions or extra_hook_codes), or null */
  problemDetail?: string | null
  registeredStageId: string | null
  /** the page versions and extra hook codes in force */
  settings?: ImportSettings
}

/**
 * Pure: the import's settings from hub_cyy, read strictly: page_versions (readPageVersions) and extra_hook_codes
 * (readExtraHookCodes). A malformed key is a problem and the import refuses to write; it never falls back silently.
 */
export function importSettings(hubCyy: Record<string, unknown> | null | undefined): { settings: ImportSettings; problem: string | null } {
  const pv = readPageVersions(hubCyy?.page_versions)
  const hc = readExtraHookCodes(hubCyy?.extra_hook_codes)
  return { settings: { versions: pv.versions, extraHookCodes: hc.codes }, problem: pv.problem ?? hc.problem }
}

/** Reads everything the plan needs and plans every row. Writes nothing. */
export async function planImport(db: SupabaseClient, orgId: string, csv: string, now = new Date(), opts: { ownRowsOnly?: boolean } = {}): Promise<ImportPlan> {
  const read = readRows(csv)
  const empty = (problem: string, problemDetail: string | null = null): ImportPlan =>
    ({ read, plans: [], summary: summarise(read, []), blockedBy: [], problem, problemDetail, registeredStageId: null })
  if (read.headers.missingRequired.length) return empty('missing_required_header')
  const { data: setRow, error: sErr } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', activeSettingsKey()).maybeSingle()
  if (sErr) throw fail('org_settings', sErr)
  const cfg = importSettings(((setRow as any)?.setting_value ?? null) as Record<string, unknown> | null)
  if (cfg.problem) return empty('settings_malformed', cfg.problem)
  if (opts.ownRowsOnly) {
    // the list is shared by every workshop: a staff import takes only the rows of the campaign it runs in
    const key = activeCampaignKey() ?? FIRST_CAMPAIGN_KEY
    const own = String((setRow as any)?.setting_value?.workshop_date ?? '') || (key === FIRST_CAMPAIGN_KEY ? '2026-12-15' : String(activeEventAt() ?? '').slice(0, 10))
    read.skipped.push(...read.rows.filter((p) => !rowBelongs(p.row, key, own)).map((p) => ({ line: p.line, reason: 'other_workshop' as const })))
    read.rows = read.rows.filter((p) => rowBelongs(p.row, key, own))
  }
  const cyy = cyyPipeline(await loadPipelines(db, orgId))
  if (!cyy) return empty('pipeline_missing')
  const probe = await db.from('contact_attribution').select('contact_id', { count: 'exact', head: true }).eq('org_id', orgId)
  if (probe.error) return empty(probe.error.code === '42P01' ? 'tables_missing' : 'attribution_unreadable')

  const idx = buildIndex(await liveContacts(db, orgId))
  const matched = read.rows.map((p) => matchRow(idx, p.row.email, p.phone))
  const ids = Array.from(new Set(matched.filter(Boolean).map((c) => c!.id)))

  const hasAttr = new Set<string>(), cards = new Map<string, string>(), leads = new Map<string, ExistingLead>()
  for (const ch of chunks(ids, 200)) {
    const [a, pos] = await Promise.all([
      db.from('contact_attribution').select('contact_id').in('contact_id', ch),
      db.from('contact_pipeline_positions').select('contact_id, stage_id').eq('pipeline_id', cyy.pipeline.id).in('contact_id', ch),
    ])
    if (a.error) throw fail('contact_attribution', a.error)
    if (pos.error) throw fail('positions', pos.error)
    ;((a.data ?? []) as any[]).forEach((r) => hasAttr.add(r.contact_id))
    ;((pos.data ?? []) as any[]).forEach((r) => cards.set(r.contact_id, cyy.pipeline.stages.find((s) => s.id === r.stage_id)?.name ?? '?'))
  }
  // registration records already in the org, by the sign-up's own id (one per sign-up per source, whichever contact)
  for (const ch of chunks(Array.from(new Set(read.rows.map((p) => scopedExternalId(klaviyoExternalId(p.row))))), 200)) {
    const ev = await db.from('ad_events').select('id, external_id, metadata').eq('org_id', orgId).eq('event', 'lead').in('external_id', ch)
    if (ev.error) throw fail('ad_events', ev.error)
    ;((ev.data ?? []) as any[]).forEach((r) => { if (!leads.has(String(r.external_id ?? ''))) leads.set(String(r.external_id ?? ''), { id: r.id, metadata: r.metadata }) })
  }
  const enrolled = await existingClientEmails(db)

  // suppressions: email by address, sms compared by last 10 digits
  const supEmail = new Set<string>(), supSms = new Set<string>()
  {
    const { data, error } = await db.from('suppressions').select('channel, address').eq('org_id', orgId).is('lifted_at', null)
    if (error) throw fail('suppressions', error)
    ;((data ?? []) as any[]).forEach((s) => { if (s.channel === 'email') supEmail.add(String(s.address).toLowerCase()); else if (last10(s.address)) supSms.add(last10(s.address)) })
  }

  // consent state, matched contacts only (a new contact has none)
  const states = new Map<string, { em: string | null; es: string | null; sm: string | null; ss: string | null }>()
  for (const ch of chunks(ids, 10)) {
    await Promise.all(ch.map(async (id) => {
      const q = (channel: string, kind: string) => db.rpc('consent_state', { p_contact: id, p_channel: channel, p_kind: kind })
      const [em, es, sm, ss] = await Promise.all([q('email', 'marketing'), q('email', 'service'), q('sms', 'marketing'), q('sms', 'service')])
      const err = em.error || es.error || sm.error || ss.error
      if (err) throw fail('consent_state', err)
      states.set(id, { em: (em.data as any)?.reason ?? null, es: (es.data as any)?.reason ?? null, sm: (sm.data as any)?.reason ?? null,
        ss: (ss.data as any)?.reason ?? null })
    }))
  }

  const nowIso = now.toISOString()
  const plans = read.rows.map((p, i) => {
    const c = matched[i]
    const st = c ? states.get(c.id) : undefined
    const contactPhone = c ? c.phone : p.phone
    const facts: RowFacts = {
      contact: c, hasAttribution: !!c && hasAttr.has(c.id), card: c ? cards.get(c.id) ?? null : null,
      enrolled: enrolled.has(p.row.email.toLowerCase()), leadRecorded: leads.has(scopedExternalId(klaviyoExternalId(p.row))),
      leadExisting: leads.get(scopedExternalId(klaviyoExternalId(p.row))) ?? null,
      consent: {
        emailMarketing: st?.em ?? null, emailService: st?.es ?? null, smsMarketing: st?.sm ?? null, smsService: st?.ss ?? null,
        suppressedEmail: supEmail.has(p.row.email), suppressedSms: !!last10(p.phone) && supSms.has(last10(p.phone)),
        doNotContact: !!c?.do_not_contact, phoneMatches: !!last10(p.phone) && last10(p.phone) === last10(contactPhone),
      },
    }
    return planRow(p, orgId, facts, nowIso, cfg.settings)
  })

  const { data: routes, error: rErr } = await db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true)
  if (rErr) throw fail('campaign_routes', rErr)
  // the tags it writes and the one stage it places at (Registered), the same shape as the Zoom imports
  const blockedBy = listeningRoutes(((routes ?? []) as any[]).map((r) => String(r.source_key)),
    Array.from(new Set(plans.flatMap((p) => p.tagsWritten))), [cyy.stages.get('Registered')!.id])

  return { read, plans, summary: summarise(read, plans, cfg.settings.versions), blockedBy, problem: null, problemDetail: null,
    registeredStageId: cyy.stages.get('Registered')!.id, settings: cfg.settings }
}

// ─── Database: writes ────────────────────────────────────────────────────────────────────────────────────────────

export interface WriteResult {
  contactsCreated: number
  attributionRows: number
  tagsAdded: number
  consentGrants: number
  leadEvents: number
  leadsFilled: number
  cardsPlaced: number
  alreadyRecorded: number
  rowsUnchanged: number
  /** ids of the contacts this run created (the call-task step adds them to the matched ones) */
  createdIds: string[]
  /** contacts enrolled in the Choose Your Year text campaign after their SMS grant (cyy-sms-enroll.ts, inbox 023) */
  smsEnrolled: number
  errors: Array<{ line: number; step: string; code: string }>
}

/** Writes the plan, row by row. A row that fails one step records the error and the rest of the file continues. */
export async function writeImport(db: SupabaseClient, orgId: string, plan: ImportPlan, actor: string | null, run: RunStamp | null = null): Promise<WriteResult> {
  const res: WriteResult = { contactsCreated: 0, attributionRows: 0, tagsAdded: 0, consentGrants: 0, leadEvents: 0, leadsFilled: 0, cardsPlaced: 0,
    alreadyRecorded: 0, rowsUnchanged: 0, createdIds: [], smsEnrolled: 0, errors: [] }
  if (plan.problem || plan.blockedBy.length || !plan.registeredStageId) throw new Error('import is not allowed to write')
  const enrollAfterSmsGrant = cyySmsEnroller(db, orgId)
  const byLine = new Map<number, ParsedRow>(plan.read.rows.map((r) => [r.line, r]))
  for (const p of plan.plans) {
    if (writesNothing(p)) { res.rowsUnchanged++; continue }
    const err = (step: string, e: { code?: string } | null) => res.errors.push({ line: p.line, step, code: e?.code ?? 'unknown' })
    let contactId = p.contactId
    if (p.create) {
      // Klaviyo says this profile unsubscribed or is suppressed: no default grant, and the ledger gets the revoke so
      // Compose Email refuses them too. Anything but 'subscribed' is treated as not subscribed.
      const kState = byLine.get(p.line)?.row.email_state ?? 'subscribed'
      const made = await createContact(db, p.create, { optedOut: kState !== 'subscribed' })
      if (!made.id) { err('contact', { code: made.code ?? undefined }); continue }
      if (kState === 'unsubscribed' || kState === 'suppressed') await recordSourceEmailOptOut(db, made.id, CONSENT_SOURCE, { email_state: kState, line: p.line })
      contactId = made.id
      res.contactsCreated++
      res.createdIds.push(made.id)
      res.tagsAdded += p.tagsWritten.length
    }
    let firstTouch = true, wroteAttr = false, tagsWrote: string[] = p.create ? p.tagsWritten : [], consentWrote = 0
    if (p.attribution) {
      const { error } = await db.from('contact_attribution').insert({ ...p.attribution, contact_id: contactId })
      if (error?.code === '23505') { firstTouch = false; res.alreadyRecorded++ }
      else if (error) { err('attribution', error); continue }
      else { res.attributionRows++; wroteAttr = true }
    }
    if (!p.create && p.tagsToAdd.length) {
      // first-touch tags ride only with the attribution row this run wrote
      // (a raced first touch keeps the sign-up's own hook tags, as for any contact that already had one)
      const own = signupTags(hookTags(p.hook), {}, true)
      const add = firstTouch ? p.tagsToAdd : p.tagsToAdd.filter((t) => t === activeCampaignTag() || t === TAGS.existingClient || own.includes(t))
      const t = await addMissingTags(db, contactId!, add)
      if (t.code) err('tags', { code: t.code }); else { res.tagsAdded += t.added; tagsWrote = add }
    }
    const row = byLine.get(p.line)!.row
    for (const g of p.consent) {
      const args = consentArgs(g, contactId!, p.line, row, actor)
      if (run) args.p_evidence = { ...(args.p_evidence as Record<string, unknown>), run_id: run.id }
      const { error } = await db.rpc('record_consent', args)
      if (error) err(`consent_${g.channel}`, error); else { res.consentGrants++; consentWrote++ }
      // the text box ticked: enrolled in the Choose Your Year text campaign at once (never throws, never fails the row)
      if (!error && isSmsMarketingGrant(g) && (await enrollAfterSmsGrant(contactId!, { utmSource: row.cyy_utm_source })) === 'enrolled') res.smsEnrolled++
    }
    // a returning contact who ticked the box again: their standing consent enrolls them (the enroll is idempotent per contact)
    if (p.smsEnrollExisting && (await enrollAfterSmsGrant(contactId!, { utmSource: row.cyy_utm_source })) === 'enrolled') res.smsEnrolled++
    if (p.leadEvent) {
      const lead = stampRun(p.leadEvent, run, { contact: !!p.create, attribution: wroteAttr, tags: tagsWrote, card: p.place, consent: consentWrote })
      const { error } = await db.from('ad_events').insert({ ...lead, contact_id: contactId })
      if (error?.code === '23505') res.alreadyRecorded++
      else if (error) err('lead_event', error)
      else res.leadEvents++
    }
    if (p.leadFill) {
      // metadata only, on that one row: the keys it lacked, filled_by, filled_keys (registrations.ts fillUpdate)
      const { error } = await db.from('ad_events').update(fillUpdate(p.leadFill, run?.id ?? FILLED_BY_LIVE)).eq('id', p.leadFill.id)
      if (error) err('lead_fill', error); else res.leadsFilled++
    }
    if (p.place) {
      try {
        const r = await placeContact(db, contactId!, plan.registeredStageId, true, 'klaviyo_import')
        if (r.placed) res.cardsPlaced++
      } catch (e) { err('pipeline', { code: (e as Error).message.replace(/^place: /, '') }) }
    }
  }
  return res
}
