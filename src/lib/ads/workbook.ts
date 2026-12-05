// src/lib/ads/workbook.ts
// The Choose Your Year workbook (neuroprogeny.com/workbook): what one request writes beyond the contact, for the
// lead-capture source np-cyy-workbook (src/lib/marketing/lead-capture.ts). Hub Ingest inbox 012 Part 2, from
// hub-ingest-chat-inbox 013 and 014 (coordinator, Dec 4 and 5 2026).
//
// A workbook request is not a registration: no card, no campaign tag, no call task. It writes:
//   - the contact, created with its tags IN the INSERT (an INSERT raises no entry event), or matched;
//   - for a matched contact, the tags it lacks, except a tag an active campaign route listens on, which is held back;
//   - contact_attribution, first touch only (only when the contact has none; never updated): source website_workbook,
//     the five UTMs, the hook through the one hookFromUtm with hub_cyy.extra_hook_codes, and its hook tag with it;
//   - one ad_events lead row (source website_workbook, external_id workbook:<email>) only when the contact has no lead
//     row at all, so a person who downloads the workbook and also registers is counted once;
//   - email consent (marketing, express_consent) only with hub_cyy.workbook_notice_text set: the words the page showed,
//     never a text from the request body. Nothing over a revocation, a suppression or do_not_contact.
// Nothing sends and nothing enrolls: no enroll, send or entry-event call, no pipeline placement.
//
// Logs ids and codes only: never a name, an address or a UTM value.
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CONSENT_RULING_REF, EMAIL_CONSENT_KIND, SETTINGS_KEY, WORKBOOK_LANDED_VIA, WORKBOOK_LEAD_SOURCE, WORKBOOK_PAGE_URL,
  WORKBOOK_SOURCE_KEY, WORKBOOK_TAG, firstTouchTags, hookCodes, hookFromUtm, hookTags, readWorkbookNotice, workbookExternalId,
  type HookValue,
} from '@/lib/ads/contract'
import { addMissingTags, alreadyGranted, createContact, listeningRoutes, revoked } from '@/lib/ads/klaviyo-import'

/** The tables and RPCs this path writes (K_NO_ENROLL reads these). */
export const WORKBOOK_WRITE_TABLES = ['contacts', 'contact_attribution', 'ad_events'] as const
export const WORKBOOK_WRITE_RPCS = ['record_consent'] as const

export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const
export type Utm = Record<(typeof UTM_KEYS)[number], string | null>
const UTM_MAX = 200

/** Pure: only the five utm_ keys, each a string trimmed and cut to 200 characters; anything else (other keys, numbers, objects) is ignored. */
export function readUtm(raw: unknown): Utm {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const out = {} as Utm
  for (const k of UTM_KEYS) {
    const v = typeof o[k] === 'string' ? (o[k] as string).trim().slice(0, UTM_MAX) : ''
    out[k] = v || null
  }
  return out
}

export interface WorkbookInput { email: string; first: string; last: string; utm: Utm }

export interface WorkbookFacts {
  contact: { id: string; tags: string[] } | null
  hasAttribution: boolean
  /** the contact has any ad_events lead row */
  anyLead: boolean
  /** consent_state reasons for email marketing and service (null for a new contact) */
  emailMarketing: string | null
  emailService: string | null
  suppressedEmail: boolean
  doNotContact: boolean
}

export interface WorkbookCtx {
  orgId: string
  /** active campaign route keys of the org */
  routeKeys: string[]
  /** hub_cyy.extra_hook_codes as stored (hookCodes ignores anything invalid) */
  extraHookCodes: unknown
  /** hub_cyy.workbook_notice_text as stored */
  noticeText: unknown
  receivedIso: string
}

export interface WorkbookGrant { channel: 'email'; kind: typeof EMAIL_CONSENT_KIND; text: string }

export interface WorkbookPlan {
  hook: HookValue | 'organic'
  create: Record<string, unknown> | null
  attribution: Record<string, unknown> | null
  /** tags to add to a matched contact, after any held back */
  tagsToAdd: string[]
  /** tags an active route listens on, held back (matched contact only) */
  tagsHeld: string[]
  /** the routes that held a tag back */
  heldRoutes: string[]
  consent: WorkbookGrant | null
  /** why no consent was recorded: notice_not_set, notice_malformed, do_not_contact, opted_out, suppressed, already_granted */
  consentSkipped: string | null
  /** the problem with hub_cyy.workbook_notice_text, in words, or null */
  noticeProblem: string | null
  leadEvent: Record<string, unknown> | null
}

/** Pure: the email grant, or why there is none. The text comes only from hub_cyy.workbook_notice_text. */
export function decideWorkbookConsent(f: WorkbookFacts, noticeText: unknown): { grant: WorkbookGrant | null; skipped: string | null; problem: string | null } {
  const n = readWorkbookNotice(noticeText)
  if (n.problem) return { grant: null, skipped: 'notice_malformed', problem: n.problem }
  if (!n.text) return { grant: null, skipped: 'notice_not_set', problem: null }
  if (f.doNotContact) return { grant: null, skipped: 'do_not_contact', problem: null }
  if (revoked(f.emailMarketing) || revoked(f.emailService)) return { grant: null, skipped: 'opted_out', problem: null }
  if (f.suppressedEmail) return { grant: null, skipped: 'suppressed', problem: null }
  if (alreadyGranted(EMAIL_CONSENT_KIND, f.emailMarketing, f.emailService)) return { grant: null, skipped: 'already_granted', problem: null }
  return { grant: { channel: 'email', kind: EMAIL_CONSENT_KIND, text: n.text }, skipped: null, problem: null }
}

/** Pure: everything one workbook request writes, given what is already there. */
export function planWorkbook(w: WorkbookInput, f: WorkbookFacts, ctx: WorkbookCtx): WorkbookPlan {
  const hook = hookFromUtm(w.utm.utm_content, hookCodes(ctx.extraHookCodes))
  const first = f.hasAttribution ? [] : firstTouchTags(hookTags(hook), {})
  const want = Array.from(new Set([WORKBOOK_TAG, ...first]))
  const have = f.contact?.tags ?? []
  const missing = f.contact ? want.filter((t) => !have.includes(t)) : []
  // a matched contact's tag add raises 'tag:<slug>'; a route listening on it would enroll, so that tag is held back
  const tagsHeld = missing.filter((t) => listeningRoutes(ctx.routeKeys, [t], []).length > 0)
  const tagsToAdd = missing.filter((t) => !tagsHeld.includes(t))
  const heldRoutes = listeningRoutes(ctx.routeKeys, tagsHeld, [])
  const anyUtm = UTM_KEYS.some((k) => w.utm[k])
  const create = f.contact ? null : {
    org_id: ctx.orgId, first_name: w.first || 'Unknown', last_name: w.last || '', email: w.email, phone: null,
    source: 'hub_form', acquisition_source: WORKBOOK_SOURCE_KEY,
    acquisition_utm: anyUtm ? Object.fromEntries(UTM_KEYS.filter((k) => w.utm[k]).map((k) => [k, w.utm[k]])) : null,
    tags: want,
  }
  const attribution = f.hasAttribution ? null : {
    org_id: ctx.orgId, source: WORKBOOK_LEAD_SOURCE, platform: null, ...w.utm, first_touch_at: ctx.receivedIso, landed_via: WORKBOOK_LANDED_VIA,
  }
  const c = decideWorkbookConsent(f, ctx.noticeText)
  const leadEvent = f.anyLead ? null : {
    org_id: ctx.orgId, event: 'lead', at: ctx.receivedIso, source: WORKBOOK_LEAD_SOURCE, external_id: workbookExternalId(w.email),
    metadata: { page: WORKBOOK_LANDED_VIA, ...(heldRoutes.length ? { stage_move_skipped: heldRoutes[0], held_back: { routes: heldRoutes, tags: tagsHeld, card: null } } : {}) },
  }
  return { hook, create, attribution, tagsToAdd, tagsHeld, heldRoutes, consent: c.grant, consentSkipped: c.skipped, noticeProblem: c.problem, leadEvent }
}

/** Pure: THE record_consent arguments for the workbook's email grant. */
export function workbookConsentArgs(g: WorkbookGrant, contactId: string, receivedIso: string): Record<string, unknown> {
  return {
    p_contact: contactId, p_channel: g.channel, p_kind: g.kind, p_action: 'granted', p_basis: 'express_consent',
    p_source: WORKBOOK_SOURCE_KEY, p_text_shown: g.text,
    p_evidence: { origin: WORKBOOK_LEAD_SOURCE, page_url: WORKBOOK_PAGE_URL, shown_as: 'notice', received_at: receivedIso, ruling: CONSENT_RULING_REF },
    p_actor: null,
  }
}

const fail = (what: string, e: { code?: string } | null) => new Error(`${what}: ${e?.code ?? 'unknown'}`)

/** The org's hub_cyy (for extra_hook_codes and workbook_notice_text) and its active campaign routes. Writes nothing. */
export async function loadWorkbookCtx(db: SupabaseClient, orgId: string, receivedIso: string): Promise<WorkbookCtx> {
  const [s, r] = await Promise.all([
    db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', SETTINGS_KEY).maybeSingle(),
    db.from('campaign_routes').select('source_key').eq('org_id', orgId).eq('active', true),
  ])
  if (s.error) throw fail('org_settings', s.error)
  if (r.error) throw fail('campaign_routes', r.error)
  const hub = ((s.data as any)?.setting_value ?? null) as Record<string, unknown> | null
  return { orgId, routeKeys: ((r.data ?? []) as any[]).map((x) => String(x.source_key)), extraHookCodes: hub?.extra_hook_codes,
    noticeText: hub?.workbook_notice_text, receivedIso }
}

/** What is already there for this contact (null: a new contact). Writes nothing. */
export async function loadWorkbookFacts(db: SupabaseClient, orgId: string, contactId: string | null, email: string): Promise<WorkbookFacts> {
  const sup = await db.from('suppressions').select('address').eq('org_id', orgId).eq('channel', 'email').is('lifted_at', null).ilike('address', email.replace(/[\\%_]/g, (c) => `\\${c}`))
  if (sup.error) throw fail('suppressions', sup.error)
  const suppressedEmail = ((sup.data ?? []) as any[]).length > 0
  if (!contactId) return { contact: null, hasAttribution: false, anyLead: false, emailMarketing: null, emailService: null, suppressedEmail, doNotContact: false }
  const [c, a, e, em, es] = await Promise.all([
    db.from('contacts').select('id, tags, do_not_contact').eq('id', contactId).maybeSingle(),
    db.from('contact_attribution').select('contact_id').eq('contact_id', contactId).limit(1),
    db.from('ad_events').select('id').eq('contact_id', contactId).eq('event', 'lead').limit(1),
    db.rpc('consent_state', { p_contact: contactId, p_channel: 'email', p_kind: 'marketing' }),
    db.rpc('consent_state', { p_contact: contactId, p_channel: 'email', p_kind: 'service' }),
  ])
  if (c.error) throw fail('contacts', c.error)
  if (a.error) throw fail('contact_attribution', a.error)
  if (e.error) throw fail('ad_events', e.error)
  if (em.error || es.error) throw fail('consent_state', em.error || es.error)
  return {
    contact: { id: contactId, tags: (((c.data as any)?.tags ?? []) as string[]) },
    hasAttribution: ((a.data ?? []) as any[]).length > 0, anyLead: ((e.data ?? []) as any[]).length > 0,
    emailMarketing: (em.data as any)?.reason ?? null, emailService: (es.data as any)?.reason ?? null,
    suppressedEmail, doNotContact: !!(c.data as any)?.do_not_contact,
  }
}

export interface WorkbookWriteResult {
  contactId: string
  created: boolean
  attribution: 'written' | 'exists'
  tagsAdded: number
  tagsHeld: number
  consent: 'recorded' | string
  lead: 'written' | 'exists'
  errors: Array<{ step: string; code: string }>
}

/**
 * Writes one plan. Throws only when the contact could not be created. Every later step records its error and the
 * rest continue: a failed tag, consent or lead row never undoes the contact.
 */
export async function writeWorkbookPlan(db: SupabaseClient, p: WorkbookPlan, contactId: string | null, receivedIso: string): Promise<WorkbookWriteResult> {
  const errors: WorkbookWriteResult['errors'] = []
  let id = contactId
  if (p.create) {
    const made = await createContact(db, p.create)
    if (!made.id) throw new Error(`create: ${made.code ?? 'no id'}`)
    id = made.id
  }
  const res: WorkbookWriteResult = { contactId: id!, created: !!p.create, attribution: 'exists', tagsAdded: p.create ? (p.create.tags as string[]).length : 0,
    tagsHeld: p.tagsHeld.length, consent: p.consentSkipped ?? 'none', lead: 'exists', errors }
  let firstTouch = false
  if (p.attribution) {
    const { error } = await db.from('contact_attribution').insert({ ...p.attribution, contact_id: id })
    if (!error) { firstTouch = true; res.attribution = 'written' }
    else if (error.code !== '23505') errors.push({ step: 'attribution', code: error.code ?? 'unknown' })
  }
  if (!p.create && p.tagsToAdd.length) {
    // first-touch tags ride only with the attribution row this request wrote
    const add = firstTouch ? p.tagsToAdd : p.tagsToAdd.filter((t) => !/^(hook|warm|q1|q2):/.test(t))
    const t = await addMissingTags(db, id!, add)
    if (t.code) errors.push({ step: 'tags', code: t.code }); else res.tagsAdded = t.added
  }
  if (p.consent) {
    const { error } = await db.rpc('record_consent', workbookConsentArgs(p.consent, id!, receivedIso))
    if (error) errors.push({ step: 'consent', code: error.code ?? 'unknown' }); else res.consent = 'recorded'
  }
  if (p.leadEvent) {
    const { error } = await db.from('ad_events').insert({ ...p.leadEvent, contact_id: id })
    if (!error) res.lead = 'written'
    else if (error.code !== '23505') errors.push({ step: 'lead_event', code: error.code ?? 'unknown' })
  }
  return res
}
