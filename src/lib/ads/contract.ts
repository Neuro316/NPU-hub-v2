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
//              digits of a phone make one person). A match never creates a second contact. The campaign tag
//              (TAGS.campaign) is always added. The hook, warm and qualifier tags describe the first touch, so they are
//              written ONLY together with the contact_attribution row (firstTouchTags), and never added to a contact
//              that already has one. A contact that existed before (for example from the Sensorium import) and has no
//              attribution row yet gets the row and all of those tags on this first touch.
//   FIRST TOUCH  Attribution is first touch with a 30 day window (ATTRIBUTION). The contact_attribution row is written
//              only when the contact has none, and an existing row is never updated; the first touch is kept.
//   CONSENT    Consent is never downgraded: a lead without a tick never revokes a consent already given. And it is never
//              overwritten from a no to a yes: a person who opted out (a revoked consent) stays opted out even when a
//              later form arrives ticked. A tick records a grant only where the person has no opt-out on that channel.
//   ATTENDED   A registrant attended when their joins sum to 10 minutes or more (ATTENDED_MIN_MINUTES). Rejoins sum:
//              the participant import has one row per join.
//   STAYED TO END  Present at or after drawing_time (hub_cyy.drawing_time): any join with no leave_time, or with a
//              leave_time at or after drawing_time. (A join that starts after drawing_time also counts; a late
//              joiner counts as stayed to end: RULED by Cameron, Dec 4 2026, hub-ingest-chat-inbox 012 item 2.)
//   GIVEAWAY   One prize only, giveaway_winner:phase1 (Cameron, Dec 2 2026). giveaway_eligible = attended AND
//              stayed_to_end (giveawayEligible). RULED by Cameron, Dec 4 2026 (hub-ingest-chat-inbox 012 item 2): "Giveaway
//              eligibility = attended AND present at or after 12:50 PM ET; a late joiner counts as stayed to end." The
//              winner is NOT drawn by the Hub: nothing here draws, and hub_cyy.giveaway_copy_enabled is not read.
//   QUALIFIED  A qualified lead attended AND answered Q2 ready now or in the next few months (isQualifiedLead). RULED by
//              Cameron, Dec 4 2026 (hub-ingest-chat-inbox 012 item 1). Only a qualified lead gets a call task.
//   NO SENDS   For Dec 15 Klaviyo captures the sign-ups and sends every email (Cameron, Dec 2 2026, "Klaviyo for
//              everything"). The Hub never emails or texts these contacts for this event; an import never enrolls.
//
// PRIVACY: q1, q2, the qualifiers object and the q1:* and q2:* tags NEVER leave the Hub toward Meta. They are not used
// for a custom audience and never sent as a Conversions API parameter. Source, coordinator-inbox 007: "audiences are
// built from registrant lists only, never from health answers (Q1/Q2)."

// ─── Environment: which Supabase project the server writes to ────────────────────────────────────────────────────
//
// Every import write (Klaviyo list, Zoom registrants, Zoom attendance) re-derives the project ON THE SERVER from the
// public project URL the server's own Supabase client uses (NEXT_PUBLIC_SUPABASE_URL, a URL, not a secret), and asks
// writeGate. Nonprod writes. Production writes only when the staff member typed the word PRODUCTION on the screen.
// Any other project refuses. The browser's view is never trusted: the screen's banner only shows what the server said.

export const SUPABASE_PROJECTS: Readonly<Record<string, 'nonprod' | 'production'>> = {
  cpasntagxhxitavivwlb: 'nonprod',
  htfrfaxlcuyawtlztxxm: 'production',
}
export type ProjectKind = 'nonprod' | 'production' | 'unknown'
export interface ProjectInfo { kind: ProjectKind; ref: string }
/** The word a staff member types to write to production. Exact, upper case. */
export const PRODUCTION_WORD = 'PRODUCTION'

/** Pure: the project from a Supabase project URL (https://<ref>.supabase.co). Anything else is unknown. */
export function supabaseProjectOf(url: string | null | undefined): ProjectInfo {
  let host = ''
  try { host = new URL(String(url ?? '').trim()).hostname.toLowerCase() } catch { host = '' }
  const m = /^([a-z0-9]+)\.supabase\.(co|in)$/.exec(host)
  const ref = m ? m[1] : host
  return { kind: m ? SUPABASE_PROJECTS[ref] ?? 'unknown' : 'unknown', ref }
}

export type WriteGate = { ok: true } | { ok: false; reason: 'production_needs_word' | 'unknown_project' }

/** Pure: may this write run? Nonprod yes; production only with the typed word; an unknown project never. */
export function writeGate(project: ProjectInfo, typed: unknown): WriteGate {
  if (project.kind === 'nonprod') return { ok: true }
  if (project.kind === 'production') return typed === PRODUCTION_WORD ? { ok: true } : { ok: false, reason: 'production_needs_word' }
  return { ok: false, reason: 'unknown_project' }
}

/** Pure: what the screen shows when writeGate refuses. */
export function gateText(reason: 'production_needs_word' | 'unknown_project', p: ProjectInfo): string {
  return reason === 'production_needs_word'
    ? 'This Hub is connected to PRODUCTION. Type PRODUCTION in the box to write to production.'
    : `This Hub is connected to an unknown database project (${p.ref || 'none'}). Nothing was written.`
}

// ─── Events ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Exactly the values ad_events.event accepts (hub_255 check constraint). */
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
export const LEAD_SOURCES = ['meta_lead_form', 'zoom_direct', 'live_page', 'university', 'participant_import', 'klaviyo_cyy',
  'website_workbook'] as const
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
  /** The staff member who gets the call tasks, by email; resolved at run time to their team_members row. Empty until set. */
  call_assignee_email: string
  /** Optional override of DISCOVERY_APPOINTMENT_TYPES (hub_booking_syncs.appointment_type names, trimmed, case ignored). */
  discovery_appointment_types?: string[]
  /** Optional override of HELD_STATUSES: booking status values that mean the call was held. */
  held_statuses?: string[]
  /**
   * Days BEFORE the sign-up a discovery booking may be made and still count as a Choose Your Year booked call. Absent
   * means 0 (Shane, Dec 8 2026 ~9:00 AM ET, hub-ingest inbox 018: a booking made before someone registers does not
   * count; the person still counts as a registrant). Any value above 0 re-enables the lookback.
   */
  booking_lookback_days?: number
  /**
   * Optional: the sign-up page's consent wording by time, oldest first (PageVersion). When set it REPLACES
   * CYY_PAGE_VERSIONS whole. Malformed, the Klaviyo import refuses to write and says why (readPageVersions).
   */
  page_versions?: PageVersion[]
  /** Optional: more hook codes accepted from utm_content, beyond HOOK_CODES (exact value, trimmed, case ignored). */
  extra_hook_codes?: string[]
  /**
   * Optional: the Meta instant form ids whose leads are Choose Your Year leads (campaign tag, card at Registered).
   * A lead from any other form is still captured, tagged meta_form:<form id>. Absent or empty: every form is other.
   * Malformed, the Meta lead write refuses and says why (readMetaFormIds).
   */
  meta_form_ids?: string[]
  /**
   * Optional: what a ticked SMS box grants, per Meta form id: service or marketing. Set by a person from the box's
   * wording, never inferred. A ticked box on a form with no entry records nothing (sms_kind_not_set).
   */
  meta_form_sms_kinds?: Record<string, ConsentKind>
  /**
   * Optional: the exact words of the email notice on neuroprogeny.com/workbook, as the visitor saw them, written by the
   * coordinator from the website chat's copy. The workbook source records email consent only when this is set (a
   * non-empty string); a text sent by the browser is never evidence. Absent: nothing recorded (notice_not_set).
   * Malformed: nothing recorded (notice_malformed), the sign-up itself is still written (readWorkbookNotice).
   */
  workbook_notice_text?: string
  /**
   * Optional: true turns on the Choose Your Year registrant pull, GET /api/cron/cyy-registrants every 5 minutes (Zoom
   * registrants of meeting_id, and the last 2 days of leads of meta_form_ids). Absent or anything but true: off.
   * Hub Ingest inbox 015. Set by a person.
   */
  auto_pull?: boolean
  /** Optional: extra staff test emails, never counted as registrants and left out of the backfill (registrations.ts isStaffTest). */
  test_emails?: string[]
  /**
   * Optional: emails left out of the giveaway eligible list beyond the staff and test rule: contractors (for example
   * Defined Media) and family members, who are not on a staff domain (official rules; hub-ingest inbox 023). Absent: [].
   * Set by a person. Read leniently (zoom-match.ts readExcludedEmails).
   */
  giveaway_excluded_emails?: string[]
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

/**
 * H0 to H9 are hooks (H8 and H9 are the Dec 30 test ad sets, utm_content control_h8 and control_h9, hub-analytics inbox 021); W1 is both a hook row and an audience (it gives hook:W1 and warm:W1). H7 replaced H4 in the live
 * ads on Dec 5 2026 (coordinator-inbox 045, ad NP_Live_H7_Overstimulated_US-CA_woodsvideo, utm_content H7); H2, H3 and
 * H4 stay for history.
 */
export const HOOKS = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8', 'H9', 'W1'] as const
export type Hook = (typeof HOOKS)[number]
export type HookTag = `hook:${Hook}` | 'hook:organic'

export const TAGS = {
  campaign: 'Choose Your Year Dec 15',
  hookOrganic: 'hook:organic',
  warmW1: 'warm:W1',
  noShow: 'no_show',
  giveawayEligible: 'giveaway_eligible',
  giveawayWinnerPhase1: 'giveaway_winner:phase1',
  existingClient: 'existing_client',
  doNotCall: 'do_not_call',
} as const
export const HOOK_TAGS: readonly HookTag[] = [...HOOKS.map((h) => `hook:${h}` as HookTag), 'hook:organic']

/** Flags are tags on the contact, never columns. */
export const FLAG_TAGS = [TAGS.noShow, TAGS.giveawayEligible, TAGS.giveawayWinnerPhase1,
  TAGS.existingClient, TAGS.doNotCall] as const

const AD_NAME_HOOK = /^NP_Live_(H[0-9]|W1)(?:_|$)/i

/**
 * Ad names follow NP_Live_H#_<audience>_<format>, or NP_Live_W1_... for the W1 row; the hook is parsed from ad_name
 * (there is no hook field). hook:H0 to hook:H7, hook:W1, or hook:organic when there is no ad or the name does not match.
 */
export function hookFromAdName(adName: string | null | undefined): HookTag {
  const m = AD_NAME_HOOK.exec(String(adName ?? '').trim())
  return m ? (`hook:${m[1].toUpperCase()}` as HookTag) : 'hook:organic'
}

/**
 * Hook codes that are not an ad hook: the utm_content of a link in an email or a post, matched as the WHOLE value
 * (trimmed, case ignored) and kept in lower case, BEFORE the H0 to H9 token rule. sensorium_dec9: the Dec 9 Sensorium
 * email's sign-up link (hub-ingest-chat-inbox 012 item 4). email_dec9_h0, _h1, _h4, _h5, _h6: the Dec 9 email's five
 * batches, one per hook (coordinator-inbox 040, Dec 4 2026, relayed in hub-ingest inbox 011); email_dec9_h7: the H4 batch
 * became H7 (coordinator-inbox 045 item 3, Dec 5 2026), and email_dec9_h4 stays for history. Built in because the
 * token rule would otherwise read "h0" in email_dec9_h0 as the paid ad hook H0. Not W1, no warm tag.
 * hub_cyy.extra_hook_codes adds more with no code change.
 */
export const HOOK_CODES = ['sensorium_dec9', 'email_dec9_h0', 'email_dec9_h1', 'email_dec9_h4', 'email_dec9_h5', 'email_dec9_h6',
  'email_dec9_h7'] as const
/** An ad hook (H0 to H9, W1), a hook code in lower case, or 'organic'. */
export type HookValue = Hook | string

const normCode = (s: unknown) => String(s ?? '').trim().toLowerCase()

/**
 * Pure: hub_cyy.extra_hook_codes read strictly. Absent is []. Anything that is not an array of non-empty strings is a
 * problem, stated in words; the Klaviyo import refuses to write on it. Valid codes come back trimmed and lower case.
 */
export function readExtraHookCodes(v: unknown): { codes: string[]; problem: string | null } {
  if (v === undefined || v === null) return { codes: [], problem: null }
  if (!Array.isArray(v)) return { codes: [], problem: 'hub_cyy.extra_hook_codes must be an array of strings.' }
  const bad = v.findIndex((c) => typeof c !== 'string' || !c.trim())
  if (bad !== -1) return { codes: [], problem: `hub_cyy.extra_hook_codes[${bad}] must be a non-empty string.` }
  return { codes: Array.from(new Set(v.map(normCode))), problem: null }
}

/** Pure: the codes in force: HOOK_CODES plus the valid extra codes (anything invalid in the extras is left out). */
export function hookCodes(extra?: unknown): string[] {
  const list = Array.isArray(extra) ? extra.filter((c) => typeof c === 'string' && c.trim()).map(normCode) : []
  return Array.from(new Set([...HOOK_CODES, ...list]))
}

/**
 * THE hook from a utm_content value, for every reader (the Klaviyo import, the University events route): a known hook
 * code (HOOK_CODES or `extraCodes`), matched as the whole value, trimmed and case ignored, comes back in lower case.
 * Otherwise the first token (split on anything not a letter or digit) that is H0 to H9 or W1. Else 'organic'.
 * Reads an ad name (NP_Live_H3_...) or a bare value (h3, W1) alike.
 */
export function hookFromUtm(utmContent: string | null | undefined, extraCodes: readonly string[] = []): HookValue | 'organic' {
  const whole = normCode(utmContent)
  if (whole && hookCodes(extraCodes).includes(whole)) return whole
  const tokens = String(utmContent ?? '').split(/[^A-Za-z0-9]+/).map((t) => t.toUpperCase())
  const hit = tokens.find((t) => (HOOKS as readonly string[]).includes(t))
  return (hit as Hook | undefined) ?? 'organic'
}

/** The tags for a hook: hook:<hook>, plus warm:W1 when the hook is W1. A code gives hook:<code>, e.g. hook:sensorium_dec9. */
export function hookTags(hook: HookValue | 'organic'): string[] {
  return hook === 'organic' ? [TAGS.hookOrganic] : [`hook:${hook}`, ...(hook === 'W1' ? [TAGS.warmW1] : [])]
}

/** True when the ad set is W1: a W1 token in adset_name (split on anything that is not a letter or digit). */
export function isW1AdSet(adsetName: string | null | undefined): boolean {
  return String(adsetName ?? '').split(/[^A-Za-z0-9]+/).some((t) => t.toUpperCase() === 'W1')
}

/**
 * The ad tags for a Meta lead: its hook tag, plus warm:W1 when the ad set or the ad name is W1. hook:organic when the
 * lead is organic. FIRST TOUCH ONLY: use through firstTouchTags, never on a contact that already has attribution.
 */
export function adTags(lead: { ad_name?: string | null; adset_name?: string | null; is_organic?: boolean | null }): string[] {
  const hook = lead.is_organic ? 'hook:organic' : hookFromAdName(lead.ad_name)
  const warm = hook === 'hook:W1' || isW1AdSet(lead.adset_name)
  return [hook, ...(warm ? [TAGS.warmW1] : [])]
}

/**
 * The first-touch tags (hook, warm, qualifiers), written only together with the contact_attribution row. The caller
 * adds TAGS.campaign separately, always.
 */
export function firstTouchTags(hookAndWarm: string[], q: Qualifiers): string[] {
  return Array.from(new Set([...hookAndWarm, ...qualifierTags(q)]))
}

// ─── Qualifiers (q1, q2) ─────────────────────────────────────────────────────────────────────────────────────────
// NEVER sent to Meta (see PRIVACY above). Kept in contact_attribution.q1 / q2, inside contact_attribution.qualifiers,
// and as q1:<slug> / q2:<slug> tags.

export const QUALIFIER_KEYS = ['q1', 'q2'] as const
export type QualifierKey = (typeof QUALIFIER_KEYS)[number]
export type Qualifiers = Partial<Record<QualifierKey, string>>

/**
 * FINAL (coordinator-inbox 015 section 2, Dec 2 2026). label is what the person saw; slug is Klaviyo's value where
 * Klaviyo names one. Q2 is in READINESS ORDER (most ready first); the call queue sorts on this order, keep it.
 */
export const QUALIFIER_OPTIONS = {
  q1: [
    { label: 'Trusting my own decisions' },
    { label: 'Feeling less overwhelmed' },
    { label: 'Better sleep and energy' },
    { label: 'Focus and follow-through' },
    { label: 'My relationships' },
    { label: 'Something else' },
  ],
  q2: [
    { label: 'Ready now', slug: 'ready_now' },
    { label: 'In the next few months', slug: 'in_the_next_few_months' },
    { label: 'Just exploring', slug: 'just_exploring' },
  ],
} as const

/** Q2 readiness rank: 0 is most ready; unknown or blank answers sort last. Accepts a label or a Klaviyo slug. */
export function q2Rank(answer: string | null | undefined): number {
  const k = slugPart(String(answer ?? ''))
  const i = QUALIFIER_OPTIONS.q2.findIndex((o) => slugPart(o.label) === k || slugPart(o.slug) === k)
  return i === -1 ? QUALIFIER_OPTIONS.q2.length : i
}

/** The Q2 answers that make an attendee a qualified lead (Cameron, Dec 4 2026, hub-ingest-chat-inbox 012 item 1). */
export const QUALIFIED_Q2 = ['ready_now', 'in_the_next_few_months'] as const

/**
 * Pure, no I/O (Hub Analytics imports it for the scorecard): a qualified lead attended AND answered Q2 ready now or in
 * the next few months. Q2 as a label or a slug, read through the same normaliser as q2Rank. Just exploring, an empty
 * and an unknown Q2 are not qualified; a person who did not attend never is. `attended` means the contact has the
 * attended ad_events row for this campaign's meeting (the row the attendance import writes), and nothing else.
 */
export function isQualifiedLead(attended: boolean, q2: string | null | undefined): boolean {
  if (attended !== true) return false
  const o = QUALIFIER_OPTIONS.q2[q2Rank(q2)]
  return !!o && (QUALIFIED_Q2 as readonly string[]).includes(o.slug)
}

/** The Hub's slug rule (slugPart in src/lib/marketing/ui-logic.ts, public.hub_slug in SQL), repeated so this file imports nothing. */
export function slugPart(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
}

/**
 * The tags for the answers (ruled Dec 1 2026: tags as well as the qualifiers field): q1:<slug> and q2:<slug>, with
 * slugPart of the slug or the label, so q2:ready-now from "ready_now" or "Ready now", and q1:trusting-my-own-decisions.
 * A blank answer gives no tag. FIRST TOUCH ONLY (through firstTouchTags).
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
// Read from the Graph API by the webhook (POST /api/intake/meta) and the staff pull (src/lib/ads/meta-leads.ts). The
// answers are mapped by the form's question keys (META_FIELD_MAP); consent comes from what the FORM showed (its notice
// and its checkboxes, read from the form), never from a tick field of the lead alone.

export interface MetaLead {
  full_name: string
  email: string
  /** As Meta sends it; the Hub normalises. Optional: the form may be submitted without one. */
  phone?: string | null
  q1?: string | null
  q2?: string | null
  /** Answers to form questions META_FIELD_MAP does not know, under their own question keys. Never guessed into q1 or q2. */
  qualifiers?: Record<string, string>
  /** The custom disclaimer checkboxes as the lead answered them (checkbox key, ticked or not). */
  checkboxes?: Array<{ key: string; checked: boolean }>
  /** Not used by the webhook: consent comes from the form (meta-leads.ts decideMetaConsent). */
  email_consent?: ConsentTick
  /** Not used by the webhook: consent comes from the form (meta-leads.ts decideMetaConsent). */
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
  /** Meta's is_organic: true when the lead did not come from an ad (gives hook:organic). */
  is_organic?: boolean | null
}

/** POST /api/intake/meta: Meta's webhook (Page object, leadgen field). Public, exact path; its own checks. */
export const META_WEBHOOK_PATH = '/api/intake/meta'
/** contact_attribution.source and the lead event's source for a Meta lead. */
export const META_LEAD_SOURCE = 'meta_lead_form'
/** contacts.source for a contact a Meta lead creates: an import source, so metrics never count it twice. */
export const META_CONTACT_SOURCE = 'import_meta_lead'
/** The tag a lead from a form outside hub_cyy.meta_form_ids gets: meta_form:<form id>. */
export const META_FORM_TAG_PREFIX = 'meta_form:'
/** ad_events.external_id of a Meta lead: meta:<leadgen id>. */
export const metaExternalId = (leadId: string) => `meta:${String(leadId).trim()}`

/**
 * Pure: hub_cyy.meta_form_ids read strictly. Absent or null is [] (every form is other). Anything that is not an array
 * of non-empty strings is a problem stated in words; the Meta lead write refuses on it.
 */
export function readMetaFormIds(v: unknown): { ids: string[]; problem: string | null } {
  if (v === undefined || v === null) return { ids: [], problem: null }
  if (!Array.isArray(v)) return { ids: [], problem: 'hub_cyy.meta_form_ids must be an array of form id strings.' }
  const bad = v.findIndex((x) => typeof x !== 'string' || !x.trim())
  if (bad !== -1) return { ids: [], problem: `hub_cyy.meta_form_ids[${bad}] must be a non-empty string.` }
  return { ids: Array.from(new Set(v.map((x: string) => x.trim()))), problem: null }
}

/**
 * Pure: hub_cyy.meta_form_sms_kinds read strictly. Absent or null is {}. Present, an object of form id to service or
 * marketing; anything else is a problem stated in words, and the Meta lead write refuses on it.
 */
export function readMetaSmsKinds(v: unknown): { kinds: Record<string, ConsentKind>; problem: string | null } {
  if (v === undefined || v === null) return { kinds: {}, problem: null }
  if (typeof v !== 'object' || Array.isArray(v)) return { kinds: {}, problem: 'hub_cyy.meta_form_sms_kinds must be an object of form id to service or marketing.' }
  const out: Record<string, ConsentKind> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!k.trim()) return { kinds: {}, problem: 'hub_cyy.meta_form_sms_kinds has an empty form id.' }
    if (x !== 'service' && x !== 'marketing') return { kinds: {}, problem: `hub_cyy.meta_form_sms_kinds.${k.trim()} must be service or marketing.` }
    out[k.trim()] = x
  }
  return { kinds: out, problem: null }
}

// ─── The Choose Your Year workbook (neuroprogeny.com/workbook, hub-ingest inbox 012 Part 2) ───────────────────────

/** contact_attribution.source and ad_events.source for a workbook request. */
export const WORKBOOK_LEAD_SOURCE = 'website_workbook'
/** The lead-capture source name the website sends. */
export const WORKBOOK_SOURCE_ID = 'np-cyy-workbook'
/** The contact's source key, and the consent source of an email grant. */
export const WORKBOOK_SOURCE_KEY = 'website:np-cyy-workbook'
export const WORKBOOK_TAG = 'Choose Your Year workbook'
export const WORKBOOK_LANDED_VIA = 'neuroprogeny.com/workbook'
export const WORKBOOK_PAGE_URL = 'https://neuroprogeny.com/workbook'
/** The lead row's external_id: workbook: and the lower-cased email. */
export const workbookExternalId = (email: string) => `workbook:${String(email ?? '').trim().toLowerCase()}`

/**
 * Pure: hub_cyy.workbook_notice_text read strictly. Absent or null: no text, no problem (consent stays off,
 * notice_not_set). A non-empty string: the text, trimmed. Anything else: no text and the problem in words.
 */
export function readWorkbookNotice(v: unknown): { text: string | null; problem: string | null } {
  if (v === undefined || v === null) return { text: null, problem: null }
  if (typeof v !== 'string' || !v.trim()) return { text: null, problem: 'hub_cyy.workbook_notice_text must be a non-empty string.' }
  return { text: v.trim(), problem: null }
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
  /**
   * Optional, staff-only (inbox 013, 014): the click ids and the landing page the booking link carried, the same keys
   * nr_bookings.attribution uses. Stored on contact_attribution, never logged, never shown (only whether one is present).
   */
  gclid?: string | null
  gbraid?: string | null
  wbraid?: string | null
  fbclid?: string | null
  np_page?: string | null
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

/**
 * POST /api/intake/events (inbox 006 section 3). Public path, its own check: Authorization: Bearer <secret in env
 * HUB_INTAKE_SERVER_SECRET>, the secret the University already uses for POST /api/intake. Idempotent on external_id plus
 * kind. Answers: 200 { ok: true, outcome: 'written' | 'duplicate' }, 400 { error: 'invalid', fields: [...] } (field names
 * only), 401 { error: 'unauthorized' } (nothing written).
 */
export const BOOKING_EVENTS_PATH = '/api/intake/events'
/** ad_events.source and contact_attribution.source for every row a University event writes. */
export const BOOKING_EVENT_SOURCE = 'university'
/** contacts.source for a booker the Hub did not know: an import source, so metrics never count it as a new arrival. */
export const UNIVERSITY_CONTACT_SOURCE = 'import_university_cyy'
/**
 * ONE ID PER BOOKING, WHICHEVER PATH REPORTS IT (inbox 007 section 1 item 3): booked, held and the no-show mark of one
 * booking carry external_id 'booking:<the University's booking id>' (hub_booking_syncs.booking_id = nr_bookings.id);
 * enrolled carries 'payment:<payments.id>'. The events route stores what the University sends in the same form.
 */
export const BOOKING_ID_PREFIX = 'booking:'
export const PAYMENT_ID_PREFIX = 'payment:'
export const bookingExternalId = (id: string) => (id.startsWith(BOOKING_ID_PREFIX) ? id : `${BOOKING_ID_PREFIX}${id}`)
export const paymentExternalId = (id: string) => (id.startsWith(PAYMENT_ID_PREFIX) ? id : `${PAYMENT_ID_PREFIX}${id}`)
/** The stored external_id for an event of this kind. */
export const storedExternalId = (kind: BookingEventKind, id: string) => (kind === 'enrolled' ? paymentExternalId(id) : bookingExternalId(id))

// ─── Derived from the Hub's own data (inbox 007 and 008) ─────────────────────────────────────────────────────────

/** ad_events.source of booked and held rows derived from hub_booking_syncs. */
export const BOOKING_SYNC_SOURCE = 'booking_sync'
/** ad_events.source of enrolled rows derived from the platform's payments. */
export const PLATFORM_SYNC_SOURCE = 'platform_sync'
/** Discovery call types (coordinator, hub-ingest-chat-inbox 011: production has "Discovery Call" 2, "Interesting meeting" 4,
 * "Discussion w/ Cameron" 1; only the first is a discovery call). Overridden by hub_cyy.discovery_appointment_types. */
export const DISCOVERY_APPOINTMENT_TYPES: readonly string[] = ['Discovery Call']
/** Status values that mean held. None exists today (production: confirmed 5, cancelled 1, released 1). Overridden by
 * hub_cyy.held_statuses for when the University records one. */
export const HELD_STATUSES: readonly string[] = []
/** A booking that stands. */
export const CONFIRMED_STATUSES: readonly string[] = ['confirmed']
/** A booking given up: still booked, with metadata.cancelled; never held. */
export const CANCELLED_STATUSES: readonly string[] = ['cancelled']
/** The platform's no-show status (the lifecycle engine's booking_no_show event fires on it, src/lib/lifecycle/scan.ts:74). */
export const NO_SHOW_STATUSES: readonly string[] = ['no_show']
/** Not a booking in the Hub's code (excluded with cancelled and payment_failed, src/lib/lifecycle/scan.ts:93; never
 * counted as a booked call, docs/metrics/definitions.md:118): writes nothing. */
export const NOT_A_BOOKING_STATUSES: readonly string[] = ['released', 'payment_failed']
/** A confirmed booking with no end time is held once this many minutes have passed since it started. */
export const DEFAULT_CALL_MINUTES = 60

/**
 * A Phase 1 purchase: the payment's paywall slug (payments.description without "Paywall: ") is capacity-protocol or
 * capacity-protocol-phases-1-2-3, the same two slugs as productKind and coversPhase1 in src/lib/metrics/collect.ts:104,108,118
 * (docs/metrics/definitions.md:84), repeated here so this file imports nothing.
 */
export function isPhase1Product(description: string | null | undefined): boolean {
  const s = String(description ?? '').replace(/^Paywall:\s*/i, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return s === 'capacity-protocol' || s === 'capacity-protocol-phases-1-2-3'
}

/** A paid purchase (G3: a $0 comp is not a sale): succeeded or partially refunded, with more paid than refunded. Net in cents. */
export function paidNetCents(p: { status: string | null; amount_cents: number | null; amount_refunded_cents: number | null }): number {
  if (!['succeeded', 'partially_refunded'].includes(String(p.status ?? ''))) return 0
  const net = Number(p.amount_cents ?? 0) - Number(p.amount_refunded_cents ?? 0)
  return Number(p.amount_cents ?? 0) > 0 && net > 0 ? net : 0
}

/** The stage each kind moves the card to; rescheduled and no_show move nothing. */
export const BOOKING_KIND_STAGE: Readonly<Record<BookingEventKind, PipelineStageName | null>> = {
  booked: 'Discovery Booked', rescheduled: null, held: 'Discovery Held', no_show: null, enrolled: 'Enrolled',
}

// ─── Speed-to-lead call tasks (inbox 006 section 4) ──────────────────────────────────────────────────────────────

/** tasks.source of a call task. The idempotency key is (contact_id, source, source_id = the pipeline's uuid): one per
 * contact per campaign, ever, whatever its status. */
export const CALL_TASK_SOURCE = 'campaign'
/** ad_events.source of the contacted and not_now rows a call outcome writes. */
export const CALL_EVENT_SOURCE = 'call_task'
/** A call task is due this many hours after it is created. */
export const CALL_TASK_DUE_HOURS = 24
export const CALL_OUTCOMES = ['connected_booked', 'connected_not_now', 'voicemail', 'no_answer', 'wrong_number', 'do_not_call'] as const
export type CallOutcome = (typeof CALL_OUTCOMES)[number]
export const CALL_OUTCOME_LABELS: Readonly<Record<CallOutcome, string>> = {
  connected_booked: 'Connected, booked', connected_not_now: 'Connected, not now', voicemail: 'Voicemail', no_answer: 'No answer',
  wrong_number: 'Wrong number', do_not_call: 'Do not call',
}
/** Q1 answer that sorts first within a Q2 rank. */
export const CALL_PRIORITY_Q1 = 'Trusting my own decisions'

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

/**
 * Pure: total minutes, attended and stayed_to_end for one person's rows (see ATTENDED and STAYED TO END above).
 * A row without leave_time counts until reportTakenAt and always counts as present at the end.
 */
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
    if (!r.leave_time || b >= draw) stayed = true
  }
  const minutes = ms / 60000
  return { minutes, attended: minutes >= ATTENDED_MIN_MINUTES, stayed_to_end: stayed }
}

/**
 * giveaway_eligible: attended (10 minutes or more in total) AND stayed_to_end (present at or after drawing_time).
 * RULED by Cameron, Dec 4 2026 (hub-ingest-chat-inbox 012 item 2). A list only: the Hub never draws the winner.
 */
export function giveawayEligible(a: { attended: boolean; stayed_to_end: boolean }): boolean {
  return a.attended && a.stayed_to_end
}

// ─── Payload 5: Klaviyo profile row (CSV export of list "Choose Your Year Dec 15 Webinar", id Ry8nWX) ─────────────
// Klaviyo captures the Dec 15 sign-ups on chooseyouryear.neuroprogeny.com; the Hub imports the list after the event.
// Field names are the Klaviyo profile properties. Header matching is tolerant (src/lib/ads/klaviyo-import.ts).

export const KLAVIYO_LIST_ID = 'Ry8nWX'

/** Email subscription state for the list, when the export carries one. */
export type KlaviyoEmailState = 'subscribed' | 'unsubscribed' | 'suppressed' | 'never_subscribed'

export interface KlaviyoProfileRow {
  email: string
  first_name?: string | null
  last_name?: string | null
  /** Q1 label as shown. */
  cyy_q1?: string | null
  cyy_q1_slug?: string | null
  /** Q2 label as shown. */
  cyy_q2?: string | null
  /** ready_now, in_the_next_few_months or just_exploring. */
  cyy_q2_slug?: string | null
  cyy_mobile_phone?: string | null
  /** The reminders box (exported as True or False): true records an SMS grant of its page version's sms_kind; false or absent records nothing. */
  cyy_sms_reminders_opt_in?: boolean | null
  cyy_utm_source?: string | null
  cyy_utm_medium?: string | null
  cyy_utm_campaign?: string | null
  /** Carries the hook (hookFromUtm). */
  cyy_utm_content?: string | null
  cyy_utm_term?: string | null
  cyy_referrer?: string | null
  /** ISO 8601 UTC with milliseconds (2026-12-02T15:33:55.942Z): first_touch_at and the lead event's at, as that instant. */
  cyy_registered_at?: string | null
  /** contact_attribution.landed_via. */
  cyy_signup_page?: string | null
  /** Klaviyo profile id, when the export has one: the lead event's external_id is klaviyo:<id>. */
  profile_id?: string | null
  /** When the export has no subscription column this is null, and a row on this list is treated as subscribed. */
  email_state?: KlaviyoEmailState | null
  /** The page's consent version, sent on sign-ups from Dec 4 2026 (2026-12-04): names the page version (pickPageVersion). */
  cyy_consent_version?: string | null
  /** The email notice the page showed, sent with cyy_consent_version: preferred over the version's email_text. */
  cyy_email_notice?: string | null
  /** The SMS box text the page showed, sent with cyy_consent_version: preferred over the version's sms_text. */
  cyy_sms_text?: string | null
  /** Page v6 (coordinator-inbox 045 item 1, Dec 5 2026): whether the person typed a question for the call. */
  cyy_has_question?: boolean | null
  /**
   * Page v6: the person's question, free text, trimmed and cut to 1,000 characters. Kept only in
   * contact_attribution.qualifiers.question (first touch) and shown on the call task and /ads/calls. Never a tag, never
   * logged, never sent to Meta.
   */
  cyy_question?: string | null
  /** The workshop date the page signs up for (2026-12-30): the routing key while the list is shared (inbox 020). */
  cyy_workshop?: string | null
  cyy_stage?: string | null
  cyy_stage_slug?: string | null
  cyy_lead_event_id?: string | null
}

/**
 * Klaviyo's standard export columns the import does not use: ignored quietly, never listed as unrecognised.
 * Seen on Klaviyo's export screen by the Ads chat, Dec 3 2026 (coordinator-inbox 021). Anything outside these, the
 * mapped columns and the cyy_ properties is still listed, so a real surprise shows on the preview.
 */
export const KLAVIYO_IGNORED_COLUMNS = ['Organization', 'Locale', 'Title', 'WhatsApp BSUID', 'WhatsApp Username', 'WhatsApp Display Name',
  'WhatsApp Country Code', 'Address', 'Address 2', 'City', 'State / Region', 'Country', 'Zip Code', 'Latitude', 'Longitude'] as const

/** A row whose cyy_utm_source is this (trimmed, any case) is a test profile: skipped, counted as test_profile, nothing written. */
export const TEST_UTM_SOURCE = 'test'

// ─── Consent wording on the sign-up page (record the words the person actually saw) ──────────────────────────────
// Read verbatim from the live page by the Ads chat on Dec 3 2026 at 2:20 PM ET (coordinator-inbox 021, relayed in
// hub-ingest-chat-inbox 007). Every constant below was read at CYY_PAGE_READ_AT. If the page changes, these change
// with a new read time; a consent event already recorded keeps the text it was recorded with.

/** When the texts below were read from the live page. */
export const CYY_PAGE_READ_AT = '2026-12-03T14:20:00-05:00'
/** The sign-up page. Read Dec 3 2026 2:20 PM ET. */
export const CYY_PAGE_URL = 'https://chooseyouryear.neuroprogeny.com'
/** Email box, field email_consent, checked by default, required to submit. Read Dec 3 2026 2:20 PM ET. */
export const CYY_EMAIL_CONSENT_TEXT = 'Email me my join link, reminders and the replay.'
/** SMS box, field sms_consent, unchecked by default, optional. Read Dec 3 2026 2:20 PM ET. */
export const CYY_SMS_CONSENT_TEXT = 'Text me reminders about this session. Message and data rates may apply. Reply STOP to opt out.'
/** The line under the button, followed by the link "Privacy policy". Read Dec 3 2026 2:20 PM ET. */
export const CYY_UNDER_BUTTON_TEXT = 'Free. We never sell your information.'
/** Where the "Privacy policy" link under the button points. Read Dec 3 2026 2:20 PM ET. */
export const CYY_PRIVACY_URL = 'https://neuroprogeny.com/privacy-policy'
/** The list subscription's custom_source in Klaviyo (the email grant). Read Dec 3 2026 2:20 PM ET. */
export const KLAVIYO_CUSTOM_SOURCE = 'Choose Your Year landing page'
/** consent_events.source for a grant made on the page (the form:<slug> pattern; record_consent takes any source with text shown). */
export const CYY_CONSENT_SOURCE = 'page:chooseyouryear.neuroprogeny.com'

/**
 * Email is marketing in every page version. RULED by Cameron, Dec 4 2026 (coordinator-inbox 033 item 1): "Email is
 * opt-out for this US list ... record every sign-up as consent_events email / marketing / granted, basis
 * express_consent". The SMS kind comes from the sign-up's page version (PageVersion.sms_kind), not from a constant.
 */
export const EMAIL_CONSENT_KIND = 'marketing' as const
export type ConsentKind = 'marketing' | 'service'
/** The ruling every consent event of this import cites in its evidence. */
export const CONSENT_RULING_REF = 'coordinator-inbox 033, Dec 4 2026'

// ─── Page versions: the consent wording a sign-up saw, by the time it signed up ──────────────────────────────────

export interface PageVersion {
  /** ISO 8601 with offset: from this instant on, the page said what is below. */
  effective_at: string
  /** What the page said about email: the email box's text, or the notice under the form when there is no box. */
  email_text: string
  /** 'checkbox' (a box to tick) or 'notice' (a sentence, no box). Optional in hub_cyy; default 'checkbox'. */
  email_shown_as?: 'checkbox' | 'notice'
  /** The SMS box's text. */
  sms_text: string
  /** What a ticked SMS box grants. */
  sms_kind: ConsentKind
  /** Klaviyo's cyy_consent_version for sign-ups under this version, when the page sends one. Optional; default null. */
  consent_version?: string | null
}

/**
 * THE built-in page versions, oldest first (the default of hub_cyy.page_versions). Version 1 is the page as read by the
 * Ads chat on Dec 3 2026 at 2:20 PM ET (CYY_PAGE_READ_AT), in force from the beginning. Version 2 is the page from
 * 2026-12-04T13:58:00Z (8:58 AM ET), reported by the Ads chat through the coordinator on Dec 4 2026: no email box, an
 * email notice, and the widened SMS box (coordinator-inbox 033 item 2: ticks after the change are marketing).
 */
export const CYY_PAGE_VERSIONS: readonly PageVersion[] = [
  {
    effective_at: '1970-01-01T00:00:00Z',
    email_text: CYY_EMAIL_CONSENT_TEXT,
    email_shown_as: 'checkbox',
    sms_text: CYY_SMS_CONSENT_TEXT,
    sms_kind: 'service',
    consent_version: null,
  },
  {
    effective_at: '2026-12-04T13:58:00Z',
    email_text: "By registering, you'll receive emails from Neuro Progeny about this session, future webinars and occasional updates. You can unsubscribe at any time.",
    email_shown_as: 'notice',
    sms_text: 'Text me reminders about this and future webinars. Message and data rates may apply. Reply STOP to opt out.',
    sms_kind: 'marketing',
    consent_version: '2026-12-04',
  },
]

/**
 * Pure: hub_cyy.page_versions read strictly. Absent (undefined or null) is the built-in CYY_PAGE_VERSIONS. Present, it
 * must be a non-empty array, oldest first with strictly increasing effective_at, each entry with a readable
 * effective_at, a non-empty email_text and sms_text, sms_kind service or marketing, an email_shown_as of checkbox or
 * notice when given, and a consent_version that is a non-empty string, unique, when given. Anything else is a problem
 * stated in words, and the Klaviyo import refuses to write. It never falls back silently.
 */
export function readPageVersions(v: unknown): { versions: PageVersion[]; problem: string | null } {
  if (v === undefined || v === null) return { versions: CYY_PAGE_VERSIONS.slice(), problem: null }
  const no = (problem: string) => ({ versions: [] as PageVersion[], problem })
  if (!Array.isArray(v) || !v.length) return no('hub_cyy.page_versions must be a non-empty array of page versions, oldest first.')
  const out: PageVersion[] = [], seen = new Set<string>()
  for (let i = 0; i < v.length; i++) {
    const x = v[i], at = `hub_cyy.page_versions[${i}]`
    if (!x || typeof x !== 'object' || Array.isArray(x)) return no(`${at} must be an object.`)
    const t = Date.parse(String(x.effective_at ?? ''))
    if (typeof x.effective_at !== 'string' || !Number.isFinite(t)) return no(`${at}.effective_at is missing or not a readable time.`)
    if (typeof x.email_text !== 'string' || !x.email_text.trim()) return no(`${at}.email_text is missing or empty.`)
    if (typeof x.sms_text !== 'string' || !x.sms_text.trim()) return no(`${at}.sms_text is missing or empty.`)
    if (x.sms_kind !== 'service' && x.sms_kind !== 'marketing') return no(`${at}.sms_kind must be service or marketing.`)
    if (x.email_shown_as !== undefined && x.email_shown_as !== 'checkbox' && x.email_shown_as !== 'notice') return no(`${at}.email_shown_as must be checkbox or notice.`)
    const cv = x.consent_version
    if (cv !== undefined && cv !== null && (typeof cv !== 'string' || !cv.trim())) return no(`${at}.consent_version must be a non-empty string or null.`)
    if (typeof cv === 'string' && seen.has(cv.trim())) return no(`${at}.consent_version ${cv.trim()} is used twice.`)
    if (typeof cv === 'string') seen.add(cv.trim())
    if (i > 0 && t <= Date.parse(out[i - 1].effective_at)) return no(`hub_cyy.page_versions is out of order: entry ${i} is not later than entry ${i - 1}.`)
    out.push({ effective_at: x.effective_at, email_text: x.email_text, email_shown_as: x.email_shown_as ?? 'checkbox', sms_text: x.sms_text,
      sms_kind: x.sms_kind, consent_version: typeof cv === 'string' ? cv.trim() : null })
  }
  return { versions: out, problem: null }
}

export type VersionBy = 'consent_version' | 'registered_at' | 'no_time'

/**
 * Pure: the page version a sign-up saw. Klaviyo's cyy_consent_version, when present, names it (matched to
 * consent_version); a value that matches no version is unknown (null: nothing is recorded for the row). Without one, the
 * latest version whose effective_at is at or before cyy_registered_at. No readable cyy_registered_at, or a time before
 * every version: the first (built-in) version.
 */
export function pickPageVersion(versions: readonly PageVersion[], registeredAt: string | null | undefined,
  consentVersion?: string | null): { version: PageVersion; by: VersionBy } | null {
  const cv = String(consentVersion ?? '').trim()
  if (cv) {
    const hit = versions.find((x) => x.consent_version === cv)
    return hit ? { version: hit, by: 'consent_version' } : null
  }
  const t = Date.parse(String(registeredAt ?? ''))
  if (!Number.isFinite(t)) return { version: versions[0], by: 'no_time' }
  let pick = versions[0]
  for (const x of versions) if (Date.parse(x.effective_at) <= t) pick = x
  return { version: pick, by: 'registered_at' }
}

/** ad_events.external_id for a Klaviyo lead: klaviyo:<profile id>, or klaviyo:<lowercased email> without one. */
export function klaviyoExternalId(row: Pick<KlaviyoProfileRow, 'profile_id' | 'email'>): string {
  const id = String(row.profile_id ?? '').trim()
  return `klaviyo:${id || String(row.email ?? '').trim().toLowerCase()}`
}

// ─── Rows (hub_255) ──────────────────────────────────────────────────────────────────────────────────────────────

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
  /** q1 and q2 as shown, and for a Meta lead the answers to questions META_FIELD_MAP does not know, by question key. */
  qualifiers: Qualifiers & Record<string, string | null>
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
