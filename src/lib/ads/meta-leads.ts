// src/lib/ads/meta-leads.ts
// What a Meta lead writes (hub-ingest inbox 010 section 5), for the webhook (POST /api/intake/meta) and the staff pull
// (the Meta leads tab on /ads/import, POST /api/intake/meta/pull). Both go through the same functions.
//
// EVERY DECISION IS A PURE FUNCTION (verifyChallenge, signatureValid, leadgenChanges, readMetaSettings, mapLead,
// smsCheckbox, decideMetaConsent, metaConsentArgs, planMetaLead, summariseMeta) so scripts/ads/ingest-tamper.cjs tests
// them with no database and no network. The database layer reads, then writes what the plan says.
//
// REUSED, NOT COPIED: matching (buildIndex, matchRow: email, then phone by last 10 digits), first touch (firstTouchTags,
// adTags), the contact insert (createContact), tags (addMissingTags), consent rules (revoked, alreadyGranted), the
// route rule (listeningRoutes), the card (forwardMove, placeContact) and the call-task step (planCallTasks,
// writeCallTasks).
//
// ONE EXCEPTION (hub-campaigns inbox 023): a recorded SMS marketing grant on a Choose Your Year form enrolls the contact
// in the text campaign named by hub_cyy.sms_campaign_id, through cyy-sms-enroll.ts only. Otherwise:
// NEVER SENDS, NEVER ENROLLS: writes only META_WRITE_TABLES and META_WRITE_RPCS (and, through the call-task step, its
// tasks). No enroll, send or entry-event code. A tag add or a card placement that an active campaign route listens on
// is held back and recorded on the lead row (metadata.stage_move_skipped, listed on /ads/calls); the rows are always
// written and a lead is never refused because of a route. New contacts get their tags in the INSERT.
//
// Logs carry lead ids, form ids, counts and codes only: never a name, an email, a phone or an answer.
import { activeSettingsKey, activeCampaignTag, campaignMeta } from '@/lib/campaigns/active'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { last10 } from '@/lib/contacts/same-person'
import { isUsableEmail } from '@/lib/contacts/match'
import { toE164 } from '@/lib/phone'
import {
  TAGS, SETTINGS_KEY, EMAIL_CONSENT_KIND, CONSENT_RULING_REF, META_LEAD_SOURCE, META_CONTACT_SOURCE, META_FORM_TAG_PREFIX,
  adTags, slugPart, metaExternalId, readMetaFormIds, readMetaSmsKinds,
  type MetaLead, type ConsentKind, type MetaPlatform,
} from '@/lib/ads/contract'
import {
  buildIndex, matchRow, liveContacts, existingClientEmails, createContact, addMissingTags, listeningRoutes, chunks, revoked, alreadyGranted,
  type ContactSnap, type ConsentFacts,
} from '@/lib/ads/klaviyo-import'
import { cyyPipeline, forwardMove } from '@/lib/pipelines/live-show'
import { loadPipelines, placeContact } from '@/lib/pipelines/positions'
import { readLead, readForm, listFormLeads, type GraphLead, type GraphForm } from '@/lib/ads/meta'
import { registrationRecord, signupTags, stampRun, planFill, fillUpdate, FILLED_BY_LIVE, type RunStamp, type ExistingLead, type LeadFill } from '@/lib/ads/registrations'
import { cyySmsEnroller, isSmsMarketingGrant } from '@/lib/ads/cyy-sms-enroll'

/** Tables this module writes, and RPCs it calls. Nothing else (the call-task step writes tasks, CALL_WRITE_TABLES). */
export const META_WRITE_TABLES = ['contacts', 'contact_attribution', 'ad_events'] as const
export const META_WRITE_RPCS = ['record_consent', 'hub_pipeline_place'] as const
/** record_consent source for a grant on a Meta form: meta_form:<form id>. */
export const metaConsentSource = (formId: string) => `${META_FORM_TAG_PREFIX}${formId}`

const fail = (what: string, e: { code?: string } | null) => new Error(`${what} read: ${e?.code ?? 'unknown'}`)
const bump = (o: Record<string, number>, k: string) => { o[k] = (o[k] ?? 0) + 1 }

// ─── The webhook's own checks ────────────────────────────────────────────────────────────────────────────────────

const sameHash = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

/**
 * Pure: Meta's verification GET. Answers hub.challenge only when hub.mode is subscribe and hub.verify_token equals the
 * configured token (constant time). An unset or short token (under 32 characters) refuses everything.
 */
export function verifyChallenge(q: { mode?: string | null; token?: string | null; challenge?: string | null }, configured: string | null | undefined): string | null {
  const want = String(configured ?? '').trim()
  if (want.length < 32) return null
  if (q.mode !== 'subscribe' || typeof q.token !== 'string' || !q.token) return null
  const ok = sameHash(q.token, want)
  const ch = String(q.challenge ?? '')
  return ok && /^[A-Za-z0-9_.-]{1,200}$/.test(ch) ? ch : null
}

/**
 * Pure: X-Hub-Signature-256 (sha256=<hex>) against HMAC SHA-256 of the RAW body with the app secret, constant time. A
 * missing or malformed header, a wrong signature, or an unset or short secret is refused: it never fails open.
 */
export function signatureValid(raw: Buffer | string, header: string | null | undefined, secret: string | null | undefined): boolean {
  const key = String(secret ?? '').trim()
  if (key.length < 16) return false
  const m = /^sha256=([0-9a-f]{64})$/i.exec(String(header ?? '').trim())
  if (!m) return false
  const want = createHmac('sha256', key).update(raw).digest()
  return timingSafeEqual(Buffer.from(m[1].toLowerCase(), 'hex'), want)
}

export interface LeadgenChange { leadId: string; formId: string | null; pageId: string }

/**
 * Pure: the leadgen changes of a webhook body for this Page. Only object page, field leadgen, and a page id equal to
 * META_PAGE_ID; everything else is ignored and named (no values) so the log can say so.
 */
export function leadgenChanges(body: unknown, pageId: string | null | undefined): { leads: LeadgenChange[]; ignored: string[] } {
  const leads: LeadgenChange[] = [], ignored: string[] = []
  const want = String(pageId ?? '').trim()
  const b = body as Record<string, any> | null
  if (!b || b.object !== 'page') return { leads, ignored: [`object:${typeof b?.object === 'string' ? b.object.slice(0, 20) : 'none'}`] }
  if (!want) return { leads, ignored: ['page_id_not_configured'] }
  for (const e of Array.isArray(b.entry) ? b.entry : []) {
    for (const c of Array.isArray(e?.changes) ? e.changes : []) {
      if (c?.field !== 'leadgen') { ignored.push(`field:${String(c?.field ?? 'none').slice(0, 20)}`); continue }
      const v = c?.value ?? {}
      const page = String(v.page_id ?? e?.id ?? '')
      if (page !== want || String(e?.id ?? page) !== want) { ignored.push('other_page'); continue }
      const id = String(v.leadgen_id ?? '').trim()
      if (!/^\d{1,30}$/.test(id)) { ignored.push('no_leadgen_id'); continue }
      leads.push({ leadId: id, formId: v.form_id ? String(v.form_id) : null, pageId: page })
    }
  }
  return { leads, ignored }
}

// ─── Settings ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface MetaSettings { formIds: string[]; smsKinds: Record<string, ConsentKind> }

/** Pure: hub_cyy.meta_form_ids and meta_form_sms_kinds, read strictly. A malformed key is a problem; nothing is written. */
export function readMetaSettings(hubCyy: Record<string, unknown> | null | undefined): { settings: MetaSettings; problem: string | null } {
  const f = readMetaFormIds(hubCyy?.meta_form_ids)
  const k = readMetaSmsKinds(hubCyy?.meta_form_sms_kinds)
  return { settings: { formIds: f.ids, smsKinds: k.kinds }, problem: f.problem ?? k.problem }
}

// ─── The answers ─────────────────────────────────────────────────────────────────────────────────────────────────

export type MetaField = 'full_name' | 'first_name' | 'last_name' | 'email' | 'phone' | 'q1' | 'q2'

/**
 * THE mapping from a form's question keys (normalised: lower case, spaces as underscores) to the lead's fields. Meta's
 * standard questions are known. The Choose Your Year form's Q1 and Q2 keys are added here once the connection test
 * shows them; until then their answers are kept in qualifiers under their own keys and listed on the preview, never
 * guessed into q1 or q2.
 */
export const META_FIELD_MAP: Readonly<Record<string, MetaField>> = {
  full_name: 'full_name',
  first_name: 'first_name',
  last_name: 'last_name',
  email: 'email',
  phone_number: 'phone',
  phone: 'phone',
}
const normKey = (k: string) => String(k ?? '').trim().toLowerCase().replace(/\s+/g, '_')

export interface MappedLead { lead: MetaLead; firstName: string; lastName: string; unknown: string[] }

/** Pure: a Graph lead and its form as the MetaLead the Hub plans with. */
export function mapLead(g: GraphLead, form: Pick<GraphForm, 'id' | 'name'>): MappedLead {
  const got: Partial<Record<MetaField, string>> = {}
  const qualifiers: Record<string, string> = {}
  const unknown: string[] = []
  for (const [k, v] of Object.entries(g.answers)) {
    const field = META_FIELD_MAP[normKey(k)]
    if (!field) { qualifiers[k] = v; unknown.push(k); continue }
    if (!got[field]) got[field] = v
  }
  const full = (got.full_name ?? [got.first_name, got.last_name].filter(Boolean).join(' ')).trim()
  const parts = full.split(/\s+/).filter(Boolean)
  const firstName = (got.first_name ?? parts[0] ?? '').trim()
  const lastName = (got.last_name ?? parts.slice(1).join(' ')).trim()
  const p = String(g.platform ?? '').toLowerCase()
  const platform: MetaPlatform = p === 'ig' || p === 'instagram' ? 'ig' : 'fb'
  return {
    lead: {
      full_name: full, email: String(got.email ?? '').trim().toLowerCase(), phone: got.phone ? (toE164(got.phone) || got.phone) : null,
      q1: got.q1 ?? null, q2: got.q2 ?? null, qualifiers, checkboxes: g.checkboxes,
      form_id: g.form_id ?? form.id, lead_id: g.id, ad_id: g.ad_id, ad_name: g.ad_name, adset_id: g.adset_id, adset_name: g.adset_name,
      campaign_id: g.campaign_id, campaign_name: g.campaign_name, created_time: g.created_time ?? '', platform, is_organic: g.is_organic,
    },
    firstName, lastName, unknown,
  }
}

// ─── Consent: recorded by what the form showed ───────────────────────────────────────────────────────────────────

/** A box's text is an SMS box when it speaks of texts or SMS. */
const SMS_BOX = /\b(sms|texts?|texting|text messages?)\b/i

/** Pure: the form's SMS checkbox: exactly one checkbox whose text speaks of texts or SMS; several is ambiguous. */
export function smsCheckbox(form: Pick<GraphForm, 'checkboxes'>): { key: string; text: string } | 'ambiguous' | null {
  const hits = form.checkboxes.filter((c) => SMS_BOX.test(c.text))
  return hits.length === 1 ? hits[0] : hits.length > 1 ? 'ambiguous' : null
}

export interface MetaGrant {
  channel: 'email' | 'sms'
  kind: ConsentKind
  /** the exact words the form showed: its notice for email, the SMS checkbox's text for SMS */
  text: string
  /** the notice's legal content id, or the checkbox key */
  ref: string | null
  shown_as: 'notice' | 'checkbox'
}

/**
 * Pure: the grants for one lead. Email (ruling 033 item 1: marketing, express_consent) with the form's own notice text;
 * a form with no notice records no email consent (form_has_no_notice). SMS only when the form had an SMS checkbox and
 * this lead ticked it, with that checkbox's exact text, of the kind hub_cyy.meta_form_sms_kinds names for the form; no
 * entry records nothing (sms_kind_not_set). Nothing over a revocation, a suppression or do_not_contact.
 */
export function decideMetaConsent(lead: MetaLead, form: Pick<GraphForm, 'notice' | 'checkboxes'>, f: ConsentFacts, smsKind: ConsentKind | null): { grants: MetaGrant[]; skipped: string[] } {
  const grants: MetaGrant[] = [], skipped: string[] = []
  if (!isUsableEmail(lead.email)) skipped.push('email:no_email')
  else if (!form.notice) skipped.push('email:form_has_no_notice')
  else if (f.doNotContact) skipped.push('email:do_not_contact')
  else if (revoked(f.emailMarketing) || revoked(f.emailService)) skipped.push('email:opted_out')
  else if (f.suppressedEmail) skipped.push('email:suppressed')
  else if (alreadyGranted(EMAIL_CONSENT_KIND, f.emailMarketing, f.emailService)) skipped.push('email:already_granted')
  else grants.push({ channel: 'email', kind: EMAIL_CONSENT_KIND, text: form.notice.text, ref: form.notice.id, shown_as: 'notice' })

  const box = smsCheckbox(form)
  const ticked = (key: string) => (lead.checkboxes ?? []).some((c) => c.key === key && c.checked)
  if (box === 'ambiguous') {
    if (form.checkboxes.some((c) => SMS_BOX.test(c.text) && ticked(c.key))) skipped.push('sms:checkbox_ambiguous')
  } else if (box && ticked(box.key)) {
    if (!smsKind) skipped.push('sms:sms_kind_not_set')
    else if (!last10(lead.phone)) skipped.push('sms:no_phone')
    else if (!f.phoneMatches) skipped.push('sms:phone_differs')
    else if (f.doNotContact) skipped.push('sms:do_not_contact')
    else if (revoked(f.smsMarketing) || revoked(f.smsService)) skipped.push('sms:opted_out')
    else if (f.suppressedSms) skipped.push('sms:suppressed')
    else if (alreadyGranted(smsKind, f.smsMarketing, f.smsService)) skipped.push('sms:already_granted')
    else grants.push({ channel: 'sms', kind: smsKind, text: box.text, ref: box.key, shown_as: 'checkbox' })
  }
  return { grants, skipped }
}

/** Pure: THE record_consent arguments for one Meta grant: the form as the source and its exact words as text_shown. */
export function metaConsentArgs(g: MetaGrant, contactId: string, lead: MetaLead, formName: string | null, actor: string | null): Record<string, unknown> {
  return {
    p_contact: contactId, p_channel: g.channel, p_kind: g.kind, p_action: 'granted', p_basis: 'express_consent',
    p_source: metaConsentSource(lead.form_id), p_text_shown: g.text,
    p_evidence: {
      origin: META_LEAD_SOURCE, form_id: lead.form_id, form_name: formName, lead_id: lead.lead_id, platform: lead.platform,
      shown_as: g.shown_as, ...(g.shown_as === 'notice' ? { notice_id: g.ref } : { checkbox_key: g.ref }),
      created_time: lead.created_time || null, ruling: CONSENT_RULING_REF,
    },
    p_actor: actor,
  }
}

// ─── The plan for one lead ───────────────────────────────────────────────────────────────────────────────────────

export interface MetaFacts {
  contact: ContactSnap | null
  hasAttribution: boolean
  /** stage name of the contact's Choose Your Year card, or null */
  card: string | null
  enrolled: boolean
  /** this lead is already stored (its meta:<id> lead row, or an attribution row with this lead_id) */
  stored: boolean
  /** this lead's meta:<id> registration record, when there is one (its id and metadata, for the fill-in) */
  leadExisting?: ExistingLead | null
  consent: ConsentFacts
}

export interface MetaPlanCtx {
  orgId: string
  settings: MetaSettings
  /** active campaign route keys of the org */
  routeKeys: string[]
  /** the Registered stage id of Choose Your Year Dec 15 */
  registeredStageId: string | null
  nowIso: string
}

export interface MetaPlan {
  leadId: string
  formId: string
  formName: string | null
  cyy: boolean
  match: 'new' | 'matched' | 'stored'
  contactId: string | null
  hook: string
  create: Record<string, unknown> | null
  attribution: Record<string, unknown> | null
  /** tags to add to an existing contact, after any held back */
  tagsToAdd: string[]
  /** tags an active route listens on, held back (existing contact only) */
  tagsHeld: string[]
  /** every tag this lead writes */
  tagsWritten: string[]
  consent: MetaGrant[]
  consentSkipped: string[]
  leadEvent: Record<string, unknown> | null
  /** a stored lead whose record lacks a hook: the keys to add to it (registrations.ts planFill), or null */
  leadFill: LeadFill | null
  place: boolean
  /** the route key that kept the card back, or null */
  placeHeld: string | null
  unknownQuestions: string[]
  existingClient: boolean
  duplicate: boolean
}

const qSlug = (v: string | null | undefined) => slugPart(String(v ?? '')) || null

/** Pure: everything one Meta lead writes, given what is already there. A stored lead writes nothing. */
export function planMetaLead(m: MappedLead, formName: string | null, form: Pick<GraphForm, 'notice' | 'checkboxes'>, f: MetaFacts, ctx: MetaPlanCtx): MetaPlan {
  const lead = m.lead
  const formId = lead.form_id
  const cyy = ctx.settings.formIds.includes(formId)
  const ad = adTags(lead)
  const base: MetaPlan = {
    leadId: lead.lead_id, formId, formName, cyy, match: 'stored', contactId: f.contact?.id ?? null, hook: ad[0], create: null, attribution: null,
    tagsToAdd: [], tagsHeld: [], tagsWritten: [], consent: [], consentSkipped: [], leadEvent: null, leadFill: null, place: false, placeHeld: null,
    unknownQuestions: m.unknown, existingClient: f.enrolled, duplicate: true,
  }
  if (f.stored && f.leadExisting) {
    // a record written before PR 139 gets its hook and form extras filled in; nothing else is written for a stored lead
    const leadFill = planFill(f.leadExisting, registrationRecord({
      orgId: ctx.orgId, source: META_LEAD_SOURCE, externalId: metaExternalId(lead.lead_id), at: lead.created_time || ctx.nowIso, hook: ad[0], utmContent: null,
      extra: { form_id: formId, form_name: formName, platform: lead.platform, ad_name: lead.ad_name ?? null, adset_name: lead.adset_name ?? null, ...(cyy ? campaignMeta() : { other_form: true }) },
    }))
    if (leadFill) return { ...base, leadFill, duplicate: false }
  }
  if (f.stored) return base

  const at = lead.created_time || ctx.nowIso
  const q1 = qSlug(lead.q1), q2 = qSlug(lead.q2)
  // the sign-up's tags: first-touch tags for a contact with no first touch, else its own hook tags (registrations.ts)
  const first = signupTags(ad, { q1: q1 ?? undefined, q2: q2 ?? undefined }, f.hasAttribution)
  const campaignTag = cyy ? activeCampaignTag() ?? TAGS.campaign : `${META_FORM_TAG_PREFIX}${formId}`
  const want = Array.from(new Set([campaignTag, ...first, ...(f.enrolled ? [TAGS.existingClient] : [])]))
  const have = f.contact?.tags ?? []
  const missing = f.contact ? want.filter((t) => !have.includes(t)) : []
  // an existing contact's tag add raises 'tag:<slug>'; a route listening on it would enroll, so that tag is held back
  const tagsHeld = missing.filter((t) => listeningRoutes(ctx.routeKeys, [t], []).length > 0)
  const tagsToAdd = missing.filter((t) => !tagsHeld.includes(t))
  const create = f.contact ? null : {
    org_id: ctx.orgId, first_name: m.firstName || 'Unknown', last_name: m.lastName || '', email: lead.email || null, phone: lead.phone ?? null,
    source: META_CONTACT_SOURCE, acquisition_source: META_LEAD_SOURCE, tags: want,
  }
  const attribution = f.hasAttribution ? null : {
    org_id: ctx.orgId, source: META_LEAD_SOURCE, platform: lead.platform, campaign_id: lead.campaign_id ?? null, campaign_name: lead.campaign_name ?? null,
    adset_id: lead.adset_id ?? null, adset_name: lead.adset_name ?? null, ad_id: lead.ad_id ?? null, ad_name: lead.ad_name ?? null,
    form_id: formId, lead_id: lead.lead_id, utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null, utm_term: null,
    q1, q2, qualifiers: { q1: lead.q1 ?? null, q2: lead.q2 ?? null, ...(lead.qualifiers ?? {}) },
    first_touch_at: at, landed_via: formName,
  }
  // the card: Choose Your Year forms only, forward only, and never while a route listens on Registered (a new position
  // raises 'stage:<id>' for a new contact too)
  const wantsCard = cyy && !!ctx.registeredStageId && forwardMove(f.card, 'Registered') !== null
  const placeHeld = wantsCard ? listeningRoutes(ctx.routeKeys, [], [ctx.registeredStageId!])[0] ?? null : null
  const held = Array.from(new Set([...tagsHeld.flatMap((t) => listeningRoutes(ctx.routeKeys, [t], [])), ...(placeHeld ? [placeHeld] : [])])).sort()
  const c = decideMetaConsent(lead, form, f.consent, ctx.settings.smsKinds[formId] ?? null)
  // the registration record: one per lead (meta:<lead id>), whatever touch came first; a stored lead returned above
  const leadEvent = registrationRecord({
    orgId: ctx.orgId, source: META_LEAD_SOURCE, externalId: metaExternalId(lead.lead_id), at, hook: ad[0], utmContent: null,
    extra: {
      form_id: formId, form_name: formName, platform: lead.platform, ad_name: lead.ad_name ?? null, adset_name: lead.adset_name ?? null,
      ...(cyy ? campaignMeta() : { other_form: true }),
      ...(held.length ? { stage_move_skipped: held[0], held_back: { routes: held, tags: tagsHeld, card: placeHeld ? 'Registered' : null } } : {}),
    },
  })
  const plan: MetaPlan = {
    ...base, match: f.contact ? 'matched' : 'new', create, attribution, tagsToAdd, tagsHeld, tagsWritten: f.contact ? tagsToAdd : want,
    consent: c.grants, consentSkipped: c.skipped, leadEvent, place: wantsCard && !placeHeld, placeHeld, duplicate: false,
  }
  plan.duplicate = !plan.create && !plan.attribution && !plan.tagsToAdd.length && !plan.consent.length && !plan.leadEvent && !plan.place
  return plan
}

// ─── The preview's counts ────────────────────────────────────────────────────────────────────────────────────────

export interface MetaSummary {
  leadsRead: number
  newContacts: number
  matched: number
  alreadyStored: number
  cyyForms: number
  otherForms: number
  hooks: Record<string, number>
  consentByForm: Record<string, { form_name: string | null; email: number; sms_service: number; sms_marketing: number }>
  consentSkipped: Record<string, number>
  unknownQuestions: Record<string, number>
  /** held back by an active route: tags and card placements */
  held: { tags: number; cards: number; routes: string[] }
  attributionRows: number
  leadEvents: number
  /** stored leads whose record, written before PR 139, gets its hook filled in */
  leadsToFill: number
  cardsPlaced: number
  nothingToWrite: number
}

/** Pure: the preview's counts. */
export function summariseMeta(plans: MetaPlan[]): MetaSummary {
  const s: MetaSummary = { leadsRead: plans.length, newContacts: 0, matched: 0, alreadyStored: 0, cyyForms: 0, otherForms: 0, hooks: {},
    consentByForm: {}, consentSkipped: {}, unknownQuestions: {}, held: { tags: 0, cards: 0, routes: [] }, attributionRows: 0, leadEvents: 0, leadsToFill: 0, cardsPlaced: 0, nothingToWrite: 0 }
  const routes = new Set<string>()
  for (const p of plans) {
    if (p.match === 'stored') s.alreadyStored++; else if (p.match === 'new') s.newContacts++; else s.matched++
    if (p.cyy) s.cyyForms++; else s.otherForms++
    bump(s.hooks, p.hook)
    const cf = s.consentByForm[p.formId] ?? (s.consentByForm[p.formId] = { form_name: p.formName, email: 0, sms_service: 0, sms_marketing: 0 })
    p.consent.forEach((g) => { if (g.channel === 'email') cf.email++; else if (g.kind === 'marketing') cf.sms_marketing++; else cf.sms_service++ })
    p.consentSkipped.forEach((k) => bump(s.consentSkipped, k))
    p.unknownQuestions.forEach((k) => bump(s.unknownQuestions, k))
    s.held.tags += p.tagsHeld.length
    if (p.placeHeld) { s.held.cards++; routes.add(p.placeHeld) }
    ;((p.leadEvent?.metadata as any)?.held_back?.routes ?? []).forEach((r: string) => routes.add(r))
    if (p.attribution) s.attributionRows++
    if (p.leadEvent) s.leadEvents++
    if (p.leadFill) s.leadsToFill++
    if (p.place) s.cardsPlaced++
    if (p.duplicate) s.nothingToWrite++
  }
  s.held.routes = Array.from(routes).sort()
  return s
}

// ─── Database: reads ─────────────────────────────────────────────────────────────────────────────────────────────

export type MetaProblem = 'settings_missing' | 'settings_ambiguous' | 'pipeline_missing' | 'settings_malformed'

export interface MetaContext {
  orgId: string
  settings: MetaSettings
  routeKeys: string[]
  registeredStageId: string | null
  pipelines: Awaited<ReturnType<typeof loadPipelines>>
  /** hub_cyy as read (for the call-task step) */
  hubCyy: Record<string, any> | null
}

/** The org's Meta settings, routes and pipeline. A malformed setting is a problem with its words; nothing is written. */
export async function loadMetaContext(db: SupabaseClient, orgId: string): Promise<{ ctx: MetaContext | null; problem: MetaProblem | null; problemDetail: string | null }> {
  const { data: setRow, error: sErr } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', activeSettingsKey()).maybeSingle()
  if (sErr) throw fail('org_settings', sErr)
  const hubCyy = ((setRow as any)?.setting_value ?? null) as Record<string, any> | null
  const s = readMetaSettings(hubCyy)
  if (s.problem) return { ctx: null, problem: 'settings_malformed', problemDetail: s.problem }
  const pipelines = await loadPipelines(db, orgId)
  const cyy = cyyPipeline(pipelines)
  if (!cyy) return { ctx: null, problem: 'pipeline_missing', problemDetail: null }
  const { data: routes, error: rErr } = await db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true)
  if (rErr) throw fail('campaign_routes', rErr)
  return {
    ctx: { orgId, settings: s.settings, routeKeys: ((routes ?? []) as any[]).map((r) => String(r.source_key)),
      registeredStageId: cyy.stages.get('Registered')?.id ?? null, pipelines, hubCyy },
    problem: null, problemDetail: null,
  }
}

/** The lead ids already stored: a meta:<id> lead row, or an attribution row carrying the lead_id. */
export async function storedLeadIds(db: SupabaseClient, orgId: string, leadIds: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  for (const ch of chunks(Array.from(new Set(leadIds)), 200)) {
    const [ev, at] = await Promise.all([
      db.from('ad_events').select('external_id').eq('org_id', orgId).eq('event', 'lead').in('external_id', ch.map(metaExternalId)),
      db.from('contact_attribution').select('lead_id').eq('org_id', orgId).in('lead_id', ch),
    ])
    if (ev.error) throw fail('ad_events', ev.error)
    if (at.error) throw fail('contact_attribution', at.error)
    ;((ev.data ?? []) as any[]).forEach((r) => out.add(String(r.external_id).replace(/^meta:/, '')))
    ;((at.data ?? []) as any[]).forEach((r) => out.add(String(r.lead_id)))
  }
  return out
}

/** The meta:<id> registration records already in the org, by lead id (id and metadata, for the fill-in). */
export async function storedLeadRecords(db: SupabaseClient, orgId: string, leadIds: string[]): Promise<Map<string, ExistingLead>> {
  const out = new Map<string, ExistingLead>()
  for (const ch of chunks(Array.from(new Set(leadIds)), 200)) {
    const ev = await db.from('ad_events').select('id, external_id, metadata').eq('org_id', orgId).eq('event', 'lead').in('external_id', ch.map(metaExternalId))
    if (ev.error) throw fail('ad_events', ev.error)
    ;((ev.data ?? []) as any[]).forEach((r) => { const k = String(r.external_id).replace(/^meta:/, ''); if (!out.has(k)) out.set(k, { id: r.id, metadata: r.metadata }) })
  }
  return out
}

export interface LeadInput { mapped: MappedLead; form: GraphForm }

/** Reads everything the plans need, for a batch of leads, and plans each. Writes nothing. */
export async function planMetaLeads(db: SupabaseClient, ctx: MetaContext, items: LeadInput[], now = new Date()): Promise<MetaPlan[]> {
  const orgId = ctx.orgId
  const cyy = cyyPipeline(ctx.pipelines)!
  const stored = await storedLeadIds(db, orgId, items.map((i) => i.mapped.lead.lead_id))
  const records = await storedLeadRecords(db, orgId, items.map((i) => i.mapped.lead.lead_id))
  const idx = buildIndex(await liveContacts(db, orgId))
  const matched = items.map((i) => matchRow(idx, i.mapped.lead.email, i.mapped.lead.phone ?? null))
  const ids = Array.from(new Set(matched.filter(Boolean).map((c) => c!.id)))
  const hasAttr = new Set<string>(), cards = new Map<string, string>()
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
  const enrolled = await existingClientEmails(db)
  const supEmail = new Set<string>(), supSms = new Set<string>()
  {
    const { data, error } = await db.from('suppressions').select('channel, address').eq('org_id', orgId).is('lifted_at', null)
    if (error) throw fail('suppressions', error)
    ;((data ?? []) as any[]).forEach((s) => { if (s.channel === 'email') supEmail.add(String(s.address).toLowerCase()); else if (last10(s.address)) supSms.add(last10(s.address)) })
  }
  const states = new Map<string, { em: string | null; es: string | null; sm: string | null; ss: string | null }>()
  for (const ch of chunks(ids, 10)) {
    await Promise.all(ch.map(async (id) => {
      const q = (channel: string, kind: string) => db.rpc('consent_state', { p_contact: id, p_channel: channel, p_kind: kind })
      const [em, es, sm, ss] = await Promise.all([q('email', 'marketing'), q('email', 'service'), q('sms', 'marketing'), q('sms', 'service')])
      const err = em.error || es.error || sm.error || ss.error
      if (err) throw fail('consent_state', err)
      states.set(id, { em: (em.data as any)?.reason ?? null, es: (es.data as any)?.reason ?? null, sm: (sm.data as any)?.reason ?? null, ss: (ss.data as any)?.reason ?? null })
    }))
  }
  const pctx: MetaPlanCtx = { orgId, settings: ctx.settings, routeKeys: ctx.routeKeys, registeredStageId: ctx.registeredStageId, nowIso: now.toISOString() }
  // the same lead twice in one batch plans once
  const seen = new Set<string>()
  return items.map((it, i) => {
    const l = it.mapped.lead, c = matched[i], st = c ? states.get(c.id) : undefined
    const contactPhone = c ? c.phone : l.phone
    const facts: MetaFacts = {
      contact: c, hasAttribution: !!c && hasAttr.has(c.id), card: c ? cards.get(c.id) ?? null : null,
      enrolled: !!l.email && enrolled.has(l.email.toLowerCase()), stored: stored.has(l.lead_id) || seen.has(l.lead_id),
      leadExisting: seen.has(l.lead_id) ? null : records.get(l.lead_id) ?? null,
      consent: {
        emailMarketing: st?.em ?? null, emailService: st?.es ?? null, smsMarketing: st?.sm ?? null, smsService: st?.ss ?? null,
        suppressedEmail: !!l.email && supEmail.has(l.email.toLowerCase()), suppressedSms: !!last10(l.phone) && supSms.has(last10(l.phone)),
        doNotContact: !!c?.do_not_contact, phoneMatches: !!last10(l.phone) && last10(l.phone) === last10(contactPhone),
      },
    }
    seen.add(l.lead_id)
    return planMetaLead(it.mapped, it.form.name, it.form, facts, pctx)
  })
}

// ─── Database: writes ────────────────────────────────────────────────────────────────────────────────────────────

export interface MetaWriteResult {
  contactsCreated: number
  attributionRows: number
  tagsAdded: number
  consentGrants: number
  leadEvents: number
  leadsFilled: number
  cardsPlaced: number
  alreadyStored: number
  /** the contacts of Choose Your Year leads written (the call-task step runs on them) */
  cyyContactIds: string[]
  /** contacts enrolled in the Choose Your Year text campaign after their SMS grant (cyy-sms-enroll.ts, inbox 023) */
  smsEnrolled: number
  errors: Array<{ lead: string; step: string; code: string }>
}

/** Writes the plans, lead by lead. A lead that fails one step records the error; the rest continue. */
export async function writeMetaPlans(db: SupabaseClient, ctx: MetaContext, plans: MetaPlan[], items: LeadInput[], actor: string | null,
  run: RunStamp | null = null): Promise<MetaWriteResult> {
  const res: MetaWriteResult = { contactsCreated: 0, attributionRows: 0, tagsAdded: 0, consentGrants: 0, leadEvents: 0, leadsFilled: 0, cardsPlaced: 0, alreadyStored: 0, cyyContactIds: [], smsEnrolled: 0, errors: [] }
  const enrollAfterSmsGrant = cyySmsEnroller(db, ctx.orgId)
  const byId = new Map(items.map((i) => [i.mapped.lead.lead_id, i]))
  for (const p of plans) {
    if (p.duplicate) { res.alreadyStored++; continue }
    const err = (step: string, e: { code?: string } | null) => res.errors.push({ lead: p.leadId, step, code: e?.code ?? 'unknown' })
    if (p.match === 'stored') {
      // a stored lead: only the fill-in, metadata only on its one record; no contact, tag, consent, card or call task
      if (p.leadFill) {
        const { error } = await db.from('ad_events').update(fillUpdate(p.leadFill, run?.id ?? FILLED_BY_LIVE)).eq('id', p.leadFill.id)
        if (error) err('lead_fill', error); else res.leadsFilled++
      }
      continue
    }
    const it = byId.get(p.leadId)!
    let contactId = p.contactId
    if (p.create) {
      const made = await createContact(db, p.create)
      if (!made.id) { err('contact', { code: made.code ?? undefined }); continue }
      contactId = made.id
      res.contactsCreated++
      res.tagsAdded += p.tagsWritten.length
    }
    let firstTouch = true, wroteAttr = false, tagsWrote: string[] = p.create ? p.tagsWritten : [], consentWrote = 0
    if (p.attribution) {
      const { error } = await db.from('contact_attribution').insert({ ...p.attribution, contact_id: contactId })
      if (error?.code === '23505') firstTouch = false
      else if (error) { err('attribution', error); continue }
      else { res.attributionRows++; wroteAttr = true }
    }
    if (!p.create && p.tagsToAdd.length) {
      // first-touch tags ride only with the attribution row this run wrote
      // (a raced first touch keeps the lead's own hook tags, as for any contact that already had one)
      const add = firstTouch ? p.tagsToAdd : p.tagsToAdd.filter((t) => !/^(q1|q2):/.test(t) && t !== TAGS.hookOrganic)
      const t = await addMissingTags(db, contactId!, add)
      if (t.code) err('tags', { code: t.code }); else { res.tagsAdded += t.added; tagsWrote = add }
    }
    for (const g of p.consent) {
      const args = metaConsentArgs(g, contactId!, it.mapped.lead, p.formName, actor)
      if (run) args.p_evidence = { ...(args.p_evidence as Record<string, unknown>), run_id: run.id }
      const { error } = await db.rpc('record_consent', args)
      if (error) err(`consent_${g.channel}`, error); else { res.consentGrants++; consentWrote++ }
      // a Choose Your Year form's SMS box ticked: enrolled in the text campaign at once (never throws, never fails the lead)
      if (!error && p.cyy && isSmsMarketingGrant(g) && (await enrollAfterSmsGrant(contactId!)) === 'enrolled') res.smsEnrolled++
    }
    if (p.leadEvent) {
      const lead = stampRun(p.leadEvent, run, { contact: !!p.create, attribution: wroteAttr, tags: tagsWrote, card: p.place, consent: consentWrote })
      const { error } = await db.from('ad_events').insert({ ...lead, contact_id: contactId })
      if (error?.code === '23505') res.alreadyStored++
      else if (error) err('lead_event', error)
      else res.leadEvents++
    }
    if (p.place && ctx.registeredStageId) {
      try {
        const r = await placeContact(db, contactId!, ctx.registeredStageId, true, 'meta_lead')
        if (r.placed) res.cardsPlaced++
      } catch (e) { err('pipeline', { code: (e as Error).message.replace(/^place: /, '') }) }
    }
    if (p.cyy && contactId) res.cyyContactIds.push(contactId)
  }
  return res
}

// ─── The webhook and the pull ────────────────────────────────────────────────────────────────────────────────────

type FetchLike = typeof fetch

/** Reads each lead (and its form, once per form) from the Graph API. A Graph failure throws: the caller answers non-200. */
export async function fetchLeads(changes: Array<{ leadId: string }>, f: FetchLike = fetch): Promise<LeadInput[]> {
  const forms = new Map<string, GraphForm>()
  const out: LeadInput[] = []
  for (const c of changes) {
    const g = await readLead(c.leadId, f)
    const formId = g.form_id ?? ''
    let form = forms.get(formId)
    if (!form) { form = await readForm(formId, f); forms.set(formId, form) }
    out.push({ mapped: mapLead(g, form), form })
  }
  return out
}

/** The pull: every lead of these forms created after `since`, read from the Graph API, with each form read once. */
export async function pullLeads(formIds: string[], since: Date, f: FetchLike = fetch): Promise<LeadInput[]> {
  const out: LeadInput[] = []
  for (const id of formIds) {
    const form = await readForm(id, f)
    for (const g of await listFormLeads(id, since, f)) out.push({ mapped: mapLead({ ...g, form_id: g.form_id ?? id }, form), form })
  }
  return out
}

/** Pure: the preview hash: the plans as they would be written, so the write refuses when anything changed. */
export function planHash(plans: MetaPlan[]): string {
  const stable = plans.map((p) => [p.leadId, p.match, p.contactId, !!p.create, !!p.attribution, p.tagsWritten, p.tagsHeld,
    p.consent.map((g) => `${g.channel}:${g.kind}`), p.consentSkipped, !!p.leadEvent, p.place, p.placeHeld])
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}
