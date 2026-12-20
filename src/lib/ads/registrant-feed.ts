// src/lib/ads/registrant-feed.ts
//
// Choose Your Year sign-ups pulled in, for the two callers that are not a person at a screen (hub-ingest inbox 015):
//   - the cron GET /api/cron/cyy-registrants (every 5 minutes, only while hub_cyy.auto_pull is true): Zoom registrants of
//     hub_cyy.meeting_id and the leads of the Meta forms in hub_cyy.meta_form_ids from the last 2 days;
//   - the backfill POST /api/intake/backfill (staff): the same two, plus a Klaviyo CSV export of list Ry8nWX, as a dry
//     run (counts only) or a run that stamps its run id on every registration record and consent grant it writes.
// Each source goes through its own existing planner and writer (planImport and writeImport, planRegistrantSync and
// writeRegistrantSync, planMetaLeads and writeMetaPlans). No second mapper.
//
// ONE EXCEPTION (hub-campaigns inbox 023): the writers it calls enroll a contact whose SMS marketing grant they just
// recorded in the Choose Your Year text campaign (cyy-sms-enroll.ts); that campaign sends, through the gate. Otherwise:
// NOTHING IS SENT, NOTHING ENROLLS: this module never imports call-task, send, enrollment or entry-event code. Klaviyo and
// Zoom refuse to write at all while an active campaign route listens on a tag or stage they write (blockedBy); a Meta
// lead holds back exactly the tags and the card a route listens on and writes the rest (meta-leads.ts). So no
// campaign route fires, no email or SMS is queued and no call task is opened, whether gate_live_sends is on or off.
//
// Logs nothing; the callers log the counts this returns. Counts only: no names, emails, phones or answers.
import type { SupabaseClient } from '@supabase/supabase-js'
import { planImport, writeImport, type ImportPlan } from '@/lib/ads/klaviyo-import'
import { planRegistrantSync, writeRegistrantSync, type RegistrantSyncPlan } from '@/lib/ads/zoom-import'
import { loadMetaContext, planMetaLeads, writeMetaPlans, type LeadInput, type MetaPlan } from '@/lib/ads/meta-leads'
import { csvWithoutBrowserText } from '@/lib/ads/klaviyo-webhook'
import { isStaffTest, type RunStamp } from '@/lib/ads/registrations'
import type { ZoomRegistrantRow } from '@/lib/ads/zoom'

export type FeedSource = 'klaviyo' | 'zoom' | 'meta'

export interface FeedOptions {
  /** plan and count only; write nothing */
  dryRun: boolean
  /** the backfill's run; its id goes on every registration record and consent grant written */
  run?: RunStamp | null
  /** leave staff and test sign-ups out of the write (the backfill); the live feeds write them and the counting skips them */
  skipStaffTests: boolean
  /** hub_cyy.test_emails */
  testEmails?: readonly string[]
}

export interface FeedCounts {
  source: FeedSource
  /** sign-ups read from the source */
  read: number
  /** staff or test sign-ups left out (skipStaffTests) */
  staffTests: number
  newContacts: number
  matched: number
  /** registration records this run writes (dry run: would write) */
  registrations: number
  /** sign-ups whose registration record is already there (a repeat) */
  alreadyRecorded: number
  /** of those, records written before PR 139 that get their hook filled in (metadata keys they lack, nothing else) */
  toFill: number
  /** active campaign routes that hold the write back; Klaviyo and Zoom write nothing while any is listed */
  blockedBy: string[]
  problem: string | null
  wrote: { contacts: number; attribution: number; registrations: number; filled: number; tags: number; consent: number; cards: number; errors: number } | null
}

const empty = (source: FeedSource, problem: string | null = null): FeedCounts =>
  ({ source, read: 0, staffTests: 0, newContacts: 0, matched: 0, registrations: 0, alreadyRecorded: 0, toFill: 0, blockedBy: [], problem, wrote: null })

/** A Klaviyo CSV export of list Ry8nWX. Consent text columns written by the browser are dropped first (page versions only). */
export async function klaviyoFeed(db: SupabaseClient, orgId: string, csv: string, o: FeedOptions, now = new Date()): Promise<FeedCounts> {
  const plan: ImportPlan = await planImport(db, orgId, csvWithoutBrowserText(csv), now, { ownRowsOnly: true })
  if (plan.problem) return empty('klaviyo', plan.problem)
  const rowOf = new Map(plan.read.rows.map((r) => [r.line, r.row]))
  const staff = (line: number) => { const r = rowOf.get(line); return !!r && isStaffTest(r.email, { testEmails: o.testEmails, utmSource: r.cyy_utm_source }) }
  const kept = o.skipStaffTests ? plan.plans.filter((p) => !staff(p.line)) : plan.plans
  const out: FeedCounts = { ...empty('klaviyo'), read: plan.plans.length + plan.read.skipped.length, staffTests: plan.plans.length - kept.length,
    newContacts: kept.filter((p) => p.match === 'new').length, matched: kept.filter((p) => p.match === 'matched').length,
    registrations: kept.filter((p) => !!p.leadEvent).length, alreadyRecorded: kept.filter((p) => !p.leadEvent).length,
    toFill: kept.filter((p) => !!p.leadFill).length, blockedBy: plan.blockedBy }
  if (o.dryRun || plan.blockedBy.length) return out
  const r = await writeImport(db, orgId, { ...plan, plans: kept }, null, o.run ?? null)
  out.wrote = { contacts: r.contactsCreated, attribution: r.attributionRows, registrations: r.leadEvents, filled: r.leadsFilled, tags: r.tagsAdded, consent: r.consentGrants,
    cards: r.cardsPlaced, errors: r.errors.length }
  return out
}

/** The Zoom registrants of hub_cyy.meeting_id, as listed by the caller (listRegistrants). */
export async function zoomFeed(db: SupabaseClient, orgId: string, meetingId: string, registrants: ZoomRegistrantRow[], o: FeedOptions, now = new Date()): Promise<FeedCounts> {
  const plan: RegistrantSyncPlan = await planRegistrantSync(db, orgId, meetingId, registrants, now)
  if (plan.problem) return empty('zoom', plan.problem)
  const emailOf = new Map(registrants.map((r) => [r.id, r.email]))
  const kept = o.skipStaffTests ? plan.plans.filter((p) => !isStaffTest(emailOf.get(p.registrantId), { testEmails: o.testEmails })) : plan.plans
  const out: FeedCounts = { ...empty('zoom'), read: registrants.length, staffTests: plan.plans.length - kept.length,
    newContacts: kept.filter((p) => p.match === 'new').length, matched: kept.filter((p) => p.match === 'matched').length,
    registrations: kept.filter((p) => !!p.leadEvent).length, alreadyRecorded: kept.filter((p) => !p.leadEvent).length,
    toFill: kept.filter((p) => !!p.leadFill).length, blockedBy: plan.blockedBy }
  if (o.dryRun || plan.blockedBy.length) return out
  const r = await writeRegistrantSync(db, { ...plan, plans: kept }, o.run ?? null)
  out.wrote = { contacts: r.contactsCreated, attribution: r.attributionRows, registrations: r.leadEvents, filled: r.leadsFilled, tags: r.tagsAdded, consent: 0,
    cards: r.cardsPlaced, errors: r.errors.length }
  return out
}

/** The leads of the Choose Your Year Meta forms, as read by the caller (pullLeads over hub_cyy.meta_form_ids). */
export async function metaFeed(db: SupabaseClient, orgId: string, items: LeadInput[], o: FeedOptions, now = new Date()): Promise<FeedCounts> {
  const c = await loadMetaContext(db, orgId)
  if (!c.ctx) return empty('meta', c.problem)
  const plans: MetaPlan[] = await planMetaLeads(db, c.ctx, items, now)
  const emailOf = new Map(items.map((i) => [i.mapped.lead.lead_id, i.mapped.lead.email ?? null]))
  const kept = o.skipStaffTests ? plans.filter((p) => !isStaffTest(emailOf.get(p.leadId), { testEmails: o.testEmails })) : plans
  const out: FeedCounts = { ...empty('meta'), read: items.length, staffTests: plans.length - kept.length,
    newContacts: kept.filter((p) => p.match === 'new').length, matched: kept.filter((p) => p.match === 'matched').length,
    registrations: kept.filter((p) => !!p.leadEvent && !p.duplicate).length, alreadyRecorded: kept.filter((p) => p.duplicate || !!p.leadFill).length,
    toFill: kept.filter((p) => !!p.leadFill).length,
    blockedBy: Array.from(new Set(kept.flatMap((p) => (p.placeHeld ? [p.placeHeld] : []))))
  }
  if (o.dryRun) return out
  const r = await writeMetaPlans(db, c.ctx, kept, items, null, o.run ?? null)
  out.wrote = { contacts: r.contactsCreated, attribution: r.attributionRows, registrations: r.leadEvents, filled: r.leadsFilled, tags: r.tagsAdded, consent: r.consentGrants,
    cards: r.cardsPlaced, errors: r.errors.length }
  return out
}
